import type { AssetId } from '@/core/shared/ids';
import { ondemandReserve, scheduledBudget } from './budget';

/**
 * SPEC-008 BR-008-22/BR-008-23 — the intraday plan, derived each cycle from
 * config, the calendar and usage and never stored. Pure (AR-01): the
 * `quotes.poll` handler gathers the inputs and acts on the result.
 *
 * The budget decides **which assets** get intraday quotes, not how often all
 * of them do:
 *
 *   scheduledShare = requestQuota less the on-demand reserve      (BR-008-20)
 *   dailyAllowance = scheduledShare / trading days in the window
 *   set size       = (dailyAllowance − index calls) / polls-per-asset
 *
 * Reference (quota 1000, reserve 10%, 21 trading days, k = 3): 900 → 42/day →
 * 41 after the IBOV call → 13 assets, one poll every max(floor, 420/3) = 140
 * minutes.
 */
export interface IntradayPlanInput {
  readonly requestQuota: number;
  readonly ondemandReservePct: number;
  /** Trading days from today through today + window − 1 (`countTradingDays`). */
  readonly tradingDaysInWindow: number;
  /** Scheduled requests counted in the window, *excluding* today (on-demand draws on its own reserve, BR-008-20). */
  readonly usedInWindowBeforeToday: number;
  /** Scheduled requests counted today so far. */
  readonly usedToday: number;
  /** The provider's own remaining count, when it reported one today; `null` otherwise (BR-008-19). */
  readonly providerRemaining: number | null;
  /** `quotes.intraday_polls_per_asset`. */
  readonly pollsPerAsset: number;
  readonly sessionMinutes: number;
  /** `quotes.cadence_minutes` — one asset is never polled more often (BR-008-02). */
  readonly cadenceFloorMinutes: number;
  /** Once-daily requests that are not asset polls — the IBOV fetch. */
  readonly indexCallsPerDay: number;
  /**
   * BR-008-21: the IBOV request has not been made today yet. While true its
   * slot is held back from polling, so `bcb.sync` always finds room.
   */
  readonly indexCallPending: boolean;
  /** Polling set in priority order (watched first, then position value). */
  readonly rankedAssetIds: readonly AssetId[];
}

export interface IntradayPlan {
  readonly scheduledShare: number;
  readonly dailyAllowance: number;
  /** What today may still reach in total (scheduled) — see `canSpend`. */
  readonly todayCap: number;
  readonly intradaySetSize: number;
  readonly intradaySet: readonly AssetId[];
  /** BR-008-22: operators are alerted when this is true. */
  readonly intradaySetSmallerThanPollingSet: boolean;
  readonly spacingMinutes: number;
  /** What polling may reach today: `todayCap` less the IBOV slot while that is still pending. */
  readonly pollCap: number;
  /** BR-008-20/21: whether one more **poll** fits today. */
  canSpend(usedToday: number): boolean;
  /** Whether the IBOV request fits today (it may use the slot polling leaves). */
  canSpendIndex(usedToday: number): boolean;
}

/**
 * `quotes.poll`'s cron fires every five minutes (`worker/registrations.ts`); an
 * asset due at its spacing is therefore polled up to this much late.
 */
export const POLL_CRON_INTERVAL_MINUTES = 5;

/**
 * SPEC-008 BR-008-01/DL-008-01: the free tier's own quote delay, about 30
 * minutes — a statement of the provider's tier, not a tunable. Stated beside
 * the update interval wherever the product discloses that it is not real-time.
 */
export const PROVIDER_DELAY_MINUTES = 30;

export interface IntradayTimingInput {
  /** `quotes.intraday_polls_per_asset`. */
  readonly pollsPerAsset: number;
  readonly sessionMinutes: number;
  /** `quotes.cadence_minutes`. */
  readonly cadenceFloorMinutes: number;
}

/**
 * BR-008-02/22: minutes between two polls of one intraday-set asset — the
 * session spread over k polls, never below the cadence floor. The one place
 * this is derived: `planIntraday` polls by it and every freshness check below
 * judges by it, so the two cannot drift apart.
 */
export function intradaySpacingMinutes(input: IntradayTimingInput): number {
  return Math.max(
    input.cadenceFloorMinutes,
    Math.floor(input.sessionMinutes / Math.max(1, input.pollsPerAsset)),
  );
}

/**
 * SPEC-008 BR-008-15/24 (#271): how old an intraday quote of an asset in the
 * intraday set may be, in-session, and still be fresh — its spacing plus the
 * cron's own lateness. Judging against `quotes.cadence_minutes` (the floor)
 * would call such an asset stale for most of the day.
 */
export function intradayFreshnessMinutes(input: IntradayTimingInput): number {
  return intradaySpacingMinutes(input) + POLL_CRON_INTERVAL_MINUTES;
}

export function planIntraday(input: IntradayPlanInput): IntradayPlan {
  const scheduledShare = scheduledBudget(input.requestQuota, input.ondemandReservePct);
  const dailyAllowance = Math.floor(scheduledShare / Math.max(1, input.tradingDaysInWindow));

  // The window's own remaining share, never beyond the steady daily allowance.
  let todayCap = Math.min(
    dailyAllowance,
    Math.max(0, scheduledShare - input.usedInWindowBeforeToday),
  );
  // BR-008-19: the provider's report is authoritative and caps spending — what
  // it still has, less the reserve kept for on-demand lookups.
  if (input.providerRemaining !== null) {
    const providerCap =
      input.usedToday +
      Math.max(
        0,
        input.providerRemaining - ondemandReserve(input.requestQuota, input.ondemandReservePct),
      );
    todayCap = Math.min(todayCap, providerCap);
  }

  // Sized on the steady allowance, not today's remaining cap, so the set does
  // not shrink as the day is spent.
  const intradaySetSize = Math.floor(
    Math.max(0, dailyAllowance - input.indexCallsPerDay) / Math.max(1, input.pollsPerAsset),
  );
  const intradaySet = input.rankedAssetIds.slice(0, intradaySetSize);

  const pollCap = Math.max(0, todayCap - (input.indexCallPending ? input.indexCallsPerDay : 0));

  return {
    scheduledShare,
    dailyAllowance,
    todayCap,
    intradaySetSize,
    intradaySet,
    intradaySetSmallerThanPollingSet: intradaySet.length < input.rankedAssetIds.length,
    spacingMinutes: intradaySpacingMinutes({
      pollsPerAsset: input.pollsPerAsset,
      sessionMinutes: input.sessionMinutes,
      cadenceFloorMinutes: input.cadenceFloorMinutes,
    }),
    pollCap,
    canSpend: (usedToday) => usedToday < pollCap,
    canSpendIndex: (usedToday) => usedToday < todayCap,
  };
}

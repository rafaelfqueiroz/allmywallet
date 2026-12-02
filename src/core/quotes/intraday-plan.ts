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
  /** BR-008-20/21: whether one more scheduled request fits today. */
  canSpend(usedToday: number): boolean;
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

  return {
    scheduledShare,
    dailyAllowance,
    todayCap,
    intradaySetSize,
    intradaySet,
    intradaySetSmallerThanPollingSet: intradaySet.length < input.rankedAssetIds.length,
    spacingMinutes: Math.max(
      input.cadenceFloorMinutes,
      Math.floor(input.sessionMinutes / Math.max(1, input.pollsPerAsset)),
    ),
    canSpend: (usedToday) => usedToday < todayCap,
  };
}

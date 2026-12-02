import { businessDateInSaoPaulo, type BusinessDate, type Clock } from '@/core/shared/clock';
import type { AssetId } from '@/core/shared/ids';
import { INDEX_CALLS_PER_DAY, ondemandReserve } from '@/core/quotes/budget';
import { planIntraday, type IntradayPlan } from '@/core/quotes/intraday-plan';
import { bindingProviderRemaining } from '@/core/quotes/quota-state';
import { addDays, countTradingDays } from '@/core/quotes/trading-days';
import type {
  BudgetCounterPort,
  IndexSeriesRepositoryPort,
  QuoteRuntimeStatePort,
  TradingCalendar,
} from '@/core/quotes/ports';
import type { QuoteBudgetConfig } from './composition';

export interface LoadedIntradayPlan {
  readonly plan: IntradayPlan;
  readonly today: BusinessDate;
  /** Scheduled requests counted today so far — the figure `plan.canSpend` is asked about. */
  readonly usedToday: number;
  /** BR-008-19: the provider-reported remaining count that is binding right now, if any. */
  readonly providerRemaining: number | null;
}

/**
 * SPEC-008 BR-008-22/23 — gathers the plan's inputs the one way, for every
 * caller (`quotes.poll`, `bcb.sync`, `budget.check`): the rolling window's
 * counts, the binding provider report and the calendar's trading days. The
 * plan itself stays pure (`core/quotes/intraday-plan.ts`) and is derived
 * afresh every time, never stored.
 */
export async function loadIntradayPlan(input: {
  readonly clock: Clock;
  readonly calendar: TradingCalendar;
  readonly budgetCounter: BudgetCounterPort;
  readonly runtimeState: QuoteRuntimeStatePort;
  readonly config: QuoteBudgetConfig;
  readonly rankedAssetIds: readonly AssetId[];
  /** BR-008-21: the IBOV request is still to be made today. */
  readonly indexCallPending: boolean;
}): Promise<LoadedIntradayPlan> {
  const { clock, calendar, budgetCounter, runtimeState, config } = input;
  const now = clock.now();
  const today = clock.today();
  const windowStart = addDays(today, -(config.quotaWindowDays - 1));
  const beforeToday = await budgetCounter.usageBetween(windowStart, addDays(today, -1));
  const usedToday = (await budgetCounter.usageBetween(today, today)).scheduled;
  const providerRemaining = bindingProviderRemaining(
    await runtimeState.getProviderQuota(),
    now,
    config.quotaWindowDays,
    ondemandReserve(config.requestQuota, config.ondemandReservePct),
    (instant) => businessDateInSaoPaulo(instant) === today,
  );
  const plan = planIntraday({
    requestQuota: config.requestQuota,
    ondemandReservePct: config.ondemandReservePct,
    tradingDaysInWindow: countTradingDays(
      (date) => calendar.isTradingDay(date),
      today,
      config.quotaWindowDays,
    ),
    usedInWindowBeforeToday: beforeToday.scheduled,
    usedToday,
    providerRemaining,
    pollsPerAsset: config.intradayPollsPerAsset,
    sessionMinutes: calendar.regularSessionMinutes(),
    cadenceFloorMinutes: config.cadenceMinutes,
    indexCallsPerDay: INDEX_CALLS_PER_DAY,
    indexCallPending: input.indexCallPending,
    rankedAssetIds: input.rankedAssetIds,
  });
  return { plan, today, usedToday, providerRemaining };
}

/**
 * BR-008-21 (#271): whether today's IBOV request has been made — a stored
 * point (it succeeded), or an attempt marker (it was refused or failed). Either
 * way `bcb.sync` does not send it again, whether this is a pg-boss retry or a
 * worker-start catch-up, and polling no longer holds its slot back.
 */
export async function indexCallDoneToday(
  runtimeState: QuoteRuntimeStatePort,
  indexSeries: IndexSeriesRepositoryPort,
  today: BusinessDate,
): Promise<boolean> {
  if ((await runtimeState.getMarker('index_attempt')) === today) return true;
  return (await indexSeries.latestDate('IBOV')) === today;
}

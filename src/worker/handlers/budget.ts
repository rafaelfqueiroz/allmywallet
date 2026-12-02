import { db as globalDb, type Database } from '@/db/client';
import { logger } from '@/lib/logger';
import { clearRuntimeState, getRuntimeStateRow } from '@/config/runtime-state';
import { evaluateBudget } from '@/core/quotes/evaluate-budget';
import { computePollingSet } from '@/core/quotes/polling-set';
import { rankPollingSet } from '@/core/quotes/polling-priority';
import { addDays, countTradingDays } from '@/core/quotes/trading-days';
import { DrizzleHeldAssetsRepository } from '@/adapters/db/held-assets-repository';
import type {
  AssetCatalogPort,
  BudgetCounterPort,
  Clock,
  HeldAssetsPort,
  PollingPriorityPort,
  QuoteRuntimeStatePort,
  TradingCalendar,
} from '@/core/quotes/ports';
import { loadIntradayPlan } from './intraday-plan-loader';
import { buildQuotesComposition, resolveQuoteBudgetConfig } from './composition';

/**
 * Same DI seam as `QuotesHandlerDeps` (quotes.ts) — real by default,
 * overridable for integration tests. `database` is what config resolution
 * and the `runtime_state` read/write below run against — see quotes.ts's doc
 * comment on why it is separate from `budgetCounter`/`catalog`.
 */
export interface BudgetHandlerDeps {
  readonly database: Database;
  readonly clock: Clock;
  readonly calendar: TradingCalendar;
  readonly catalog: AssetCatalogPort;
  readonly budgetCounter: BudgetCounterPort;
  readonly heldAssets: HeldAssetsPort;
  readonly priority: PollingPriorityPort;
  readonly runtimeState: QuoteRuntimeStatePort;
}

/**
 * SPEC-008 `budget.check` — BR-008-21/22/23. The pure decision lives in
 * `core/quotes/evaluate-budget.ts` and `intraday-plan.ts`; this handler owns
 * the I/O: reading config and the rolling-window counter, and raising the two
 * operator alerts as structured warnings (the operator-facing channel this
 * project has — ARCHITECTURE §12):
 *
 *   - BR-008-21: consumption of the rolling window crossed the alert threshold.
 *   - BR-008-22: the intraday set is smaller than the polling set — the signal
 *     to consider a paid tier.
 *
 * It no longer degrades the cadence (the ladder is gone, #271): the budget
 * decides which assets get intraday quotes, not how often all of them do. A
 * `quotes.cadence_minutes` row the old ladder left in `runtime_state` would
 * override operator config forever, so this clears it.
 */
export async function handleBudgetCheck(overrides?: Partial<BudgetHandlerDeps>): Promise<void> {
  const database = overrides?.database ?? globalDb;
  const composition = buildQuotesComposition(database);
  const clock = overrides?.clock ?? composition.clock;
  const calendar = overrides?.calendar ?? composition.calendar;
  const catalog = overrides?.catalog ?? composition.catalog;
  const budgetCounter = overrides?.budgetCounter ?? composition.budgetCounter;
  const heldAssets = overrides?.heldAssets ?? new DrizzleHeldAssetsRepository(database);
  const priority = overrides?.priority ?? composition.priority;
  const runtimeState = overrides?.runtimeState ?? composition.runtimeState;
  const config = await resolveQuoteBudgetConfig(database);

  const today = clock.today();
  const isTradingDay = (date: typeof today) => calendar.isTradingDay(date);
  const windowStart = addDays(today, -(config.quotaWindowDays - 1));
  const usage = await budgetCounter.usageBetween(windowStart, today);

  const pollingSetAssets = await catalog.findByIds(
    await computePollingSet({ heldAssets, catalog }),
  );
  const ranked = rankPollingSet(await priority.describe(pollingSetAssets));
  const tradingDaysInWindow = countTradingDays(isTradingDay, today, config.quotaWindowDays);
  const { plan } = await loadIntradayPlan({
    clock,
    calendar,
    budgetCounter,
    runtimeState,
    config,
    rankedAssetIds: ranked,
    indexCallPending: false,
  });

  // BR-008-19/21: what the provider says it has counted, while that report is
  // still about the window we are measuring.
  const observation = await runtimeState.getProviderQuota();
  const windowMs = config.quotaWindowDays * 24 * 60 * 60 * 1000;
  const providerUsed =
    observation !== null &&
    observation.limit !== undefined &&
    observation.remaining !== undefined &&
    clock.now().getTime() - observation.observedAt.getTime() < windowMs
      ? Math.max(0, observation.limit - observation.remaining)
      : null;

  const evaluation = evaluateBudget({
    usage,
    providerUsed,
    requestQuota: config.requestQuota,
    budgetAlertPct: config.budgetAlertPct,
    tradingDaysElapsed: countTradingDays(isTradingDay, windowStart, config.quotaWindowDays),
    tradingDaysInWindow,
    intradaySetSize: plan.intradaySetSize,
    pollingSetSize: ranked.length,
  });

  // Both alerts are raised once per São Paulo day, not once per `budget.check`:
  // the marker lives in runtime state, so a restart does not repeat them.
  if (evaluation.alertCrossed && (await runtimeState.getMarker('alert_threshold')) !== today) {
    await runtimeState.setMarker('alert_threshold', today);
    logger.warn(
      {
        queue: 'budget.check',
        consumptionPct: evaluation.consumptionPct,
        projectedWindowUsage: evaluation.projectedWindowUsage,
        requestQuota: config.requestQuota,
        windowDays: config.quotaWindowDays,
        providerUsed,
      },
      'SPEC-008 BR-008-21: quote budget alert threshold crossed',
    );
  }

  if (evaluation.intradaySetShort && (await runtimeState.getMarker('alert_shortfall')) !== today) {
    await runtimeState.setMarker('alert_shortfall', today);
    logger.warn(
      {
        queue: 'budget.check',
        intradaySetSize: plan.intradaySetSize,
        pollingSetSize: ranked.length,
        dailyAllowance: plan.dailyAllowance,
      },
      'SPEC-008 BR-008-22: the intraday set is smaller than the polling set; consider a paid tier',
    );
  }

  // #271: the ladder wrote `quotes.cadence_minutes` here; `resolveConfig` reads
  // runtime state ahead of operator config, so a leftover row would hold the
  // poller at a stale cadence indefinitely.
  const legacyOverride = await getRuntimeStateRow(database, 'quotes.cadence_minutes');
  if (legacyOverride) {
    await clearRuntimeState(database, 'quotes.cadence_minutes');
    logger.info(
      { queue: 'budget.check' },
      'SPEC-008 BR-008-22: cleared the legacy cadence degradation; the budget now selects assets, not cadence',
    );
  }
}

import { consumptionPct, crossedAlertThreshold, projectedWindowUsage, totalUsed } from './budget';
import type { BudgetUsage } from './ports';

/**
 * SPEC-008 BR-008-21/BR-008-22 — the pure decision at the heart of
 * `budget.check`: given the rolling window's usage and the intraday plan, what
 * does an operator need to know? No I/O — the handler
 * (`src/worker/handlers/budget.ts`) owns reading config and the counter
 * (AR-01: core/ never touches either).
 */
export interface EvaluateBudgetInput {
  /** Every request counted in the rolling window, today included (BR-008-21). */
  readonly usage: BudgetUsage;
  readonly requestQuota: number;
  readonly budgetAlertPct: number;
  /**
   * BR-008-19/21: what the provider says it has counted in its window
   * (`limit − remaining`), when it reported one — it sees calls this system
   * cannot, such as refused ones from before this fix. `null` when none.
   */
  readonly providerUsed: number | null;
  /** Trading days of the window already elapsed (`from` through today), for the run rate. */
  readonly tradingDaysElapsed: number;
  readonly tradingDaysInWindow: number;
  /** From `IntradayPlan`. */
  readonly intradaySetSize: number;
  readonly pollingSetSize: number;
}

export interface EvaluateBudgetResult {
  readonly consumptionPct: number;
  /** BR-008-21: crossing this raises an alert. */
  readonly alertCrossed: boolean;
  readonly projectedWindowUsage: number;
  /** BR-008-22: the intraday set is smaller than the polling set — the signal to consider a paid tier. */
  readonly intradaySetShort: boolean;
}

export function evaluateBudget(input: EvaluateBudgetInput): EvaluateBudgetResult {
  // The provider's own count is authoritative where it is higher (BR-008-19).
  const used = Math.max(totalUsed(input.usage), input.providerUsed ?? 0);
  const effective = { scheduled: used, ondemand: 0 };
  return {
    consumptionPct: consumptionPct(effective, input.requestQuota),
    alertCrossed: crossedAlertThreshold(effective, input.requestQuota, input.budgetAlertPct),
    projectedWindowUsage: projectedWindowUsage(
      used,
      input.tradingDaysElapsed,
      input.tradingDaysInWindow,
    ),
    intradaySetShort: input.intradaySetSize < input.pollingSetSize,
  };
}

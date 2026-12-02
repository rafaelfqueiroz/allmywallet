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
  return {
    consumptionPct: consumptionPct(input.usage, input.requestQuota),
    alertCrossed: crossedAlertThreshold(input.usage, input.requestQuota, input.budgetAlertPct),
    projectedWindowUsage: projectedWindowUsage(
      totalUsed(input.usage),
      input.tradingDaysElapsed,
      input.tradingDaysInWindow,
    ),
    intradaySetShort: input.intradaySetSize < input.pollingSetSize,
  };
}

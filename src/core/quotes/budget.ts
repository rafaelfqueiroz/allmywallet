import type { BudgetUsage } from './ports';

/**
 * SPEC-008 — pure budget arithmetic over call *counts*, not money, so plain
 * JS numbers are correct here (AR-06 governs monetary amounts; a request
 * count is never one). No I/O: the worker handlers own reading
 * `BudgetCounterPort` and `runtime_state`; this module only decides.
 *
 * Every figure is over the provider's **rolling window** (BR-008-19), summed
 * by the caller from `quote_budget_daily`.
 */

/** BR-008-21/22: the once-daily IBOV fetch (`bcb.sync`) — a request that counts like any other. */
export const INDEX_CALLS_PER_DAY = 1;

/** BR-008-19: the whole free-tier ceiling in one number — one ticker per call. */
export const REQUESTS_PER_CALL = 1;

/**
 * BR-008-20: the reserve is a partition of the quota, not a soft target —
 * `Math.floor` here (never `Math.round`, banned by lint per AR-09's spirit
 * even outside money) means the scheduled share is never rounded *up* at the
 * reserve's expense.
 */
export function scheduledBudget(requestQuota: number, ondemandReservePct: number): number {
  return Math.floor((requestQuota * (100 - ondemandReservePct)) / 100);
}

export function ondemandReserve(requestQuota: number, ondemandReservePct: number): number {
  return requestQuota - scheduledBudget(requestQuota, ondemandReservePct);
}

/** BR-008-20: on-demand spend is capped at the reserve and cannot dip into the scheduled share. */
export function hasOndemandBudget(
  usage: BudgetUsage,
  requestQuota: number,
  ondemandReservePct: number,
): boolean {
  return usage.ondemand < ondemandReserve(requestQuota, ondemandReservePct);
}

export function totalUsed(usage: BudgetUsage): number {
  return usage.scheduled + usage.ondemand;
}

/** BR-008-21: consumption over the rolling window as a percent of the quota. */
export function consumptionPct(usage: BudgetUsage, requestQuota: number): number {
  if (requestQuota <= 0) return 0;
  return (totalUsed(usage) / requestQuota) * 100;
}

/** BR-008-21: crossing the alert threshold (default 70%) raises an alert. */
export function crossedAlertThreshold(
  usage: BudgetUsage,
  requestQuota: number,
  budgetAlertPct: number,
): boolean {
  return consumptionPct(usage, requestQuota) >= budgetAlertPct;
}

/**
 * BR-008-21: projected burn over the window — the run rate of the trading days
 * elapsed in the window, carried across every trading day the window holds.
 * A rolling window has no "month end" to extrapolate to, so this answers the
 * question an operator actually asks: *at the pace of the last window, would
 * a full window exceed the quota?* `Math.ceil` so the projection is the
 * conservative (higher) reading. With no trading day elapsed there is no rate.
 */
export function projectedWindowUsage(
  usedInWindow: number,
  tradingDaysElapsed: number,
  tradingDaysInWindow: number,
): number {
  if (tradingDaysElapsed <= 0) return usedInWindow;
  return Math.ceil((usedInWindow / tradingDaysElapsed) * tradingDaysInWindow);
}

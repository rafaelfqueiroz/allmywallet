import { BusinessDate } from '@/core/shared/clock';

/** `date` shifted by `days` calendar days (negative goes back). Pure; UTC arithmetic, no zone. */
export function addDays(date: BusinessDate, days: number): BusinessDate {
  const [year, month, day] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, (day ?? 1) + days));
  return BusinessDate.of(shifted.toISOString().slice(0, 10));
}

/**
 * SPEC-008 BR-008-22: the trading days in the `windowDays`-day span starting
 * at `from` (so `from` through `from + windowDays - 1`), counted with the
 * calendar's own `isTradingDay`. The calendar's holiday data reaches only the
 * years it lists (`B3_CALENDAR_YEARS`); past them `isTradingDay` reports every
 * weekday as a trading day, so a window that runs into an uncovered year
 * over-counts by that year's holidays. That errs towards a *smaller* daily
 * allowance — the safe side for a quota — and is documented rather than hidden.
 */
export function countTradingDays(
  isTradingDay: (date: BusinessDate) => boolean,
  from: BusinessDate,
  windowDays: number,
): number {
  let count = 0;
  for (let offset = 0; offset < windowDays; offset += 1) {
    if (isTradingDay(addDays(from, offset))) count += 1;
  }
  return count;
}

/**
 * SPEC-008 BR-008-27: the first regular-session open strictly after `now`,
 * looking up to two weeks ahead (a longer run of closures is a misconfigured
 * calendar). `null` when none is found — the caller then holds on
 * `retry-after` alone.
 */
export function nextSessionOpen(
  sessionFor: (date: BusinessDate) => { readonly openUtc: Date } | undefined,
  now: Date,
  today: BusinessDate,
): Date | null {
  for (let offset = 0; offset < 14; offset += 1) {
    const session = sessionFor(addDays(today, offset));
    if (session && session.openUtc.getTime() > now.getTime()) return session.openUtc;
  }
  return null;
}

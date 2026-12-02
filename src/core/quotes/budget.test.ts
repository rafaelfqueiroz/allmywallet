import { describe, expect, it } from 'vitest';
import {
  consumptionPct,
  crossedAlertThreshold,
  hasOndemandBudget,
  ondemandReserve,
  projectedWindowUsage,
  scheduledBudget,
  totalUsed,
} from './budget';

/** SPEC-008 BR-008-19/20/21 — the reserve partition and rolling-window consumption. */
describe('scheduledBudget / ondemandReserve (BR-008-20)', () => {
  it('splits the quota by the configured reserve percent — 1,000 @ 10% reserve', () => {
    // Hand-computed: 1000 * 90% = 900 scheduled, 1000 * 10% = 100 reserved.
    expect(scheduledBudget(1_000, 10)).toBe(900);
    expect(ondemandReserve(1_000, 10)).toBe(100);
  });

  it('the two halves always sum back to the whole quota, at any percent', () => {
    for (const pct of [0, 1, 7, 10, 33, 99, 100]) {
      expect(scheduledBudget(1_000, pct) + ondemandReserve(1_000, pct)).toBe(1_000);
    }
  });

  it('floors the scheduled share rather than rounding up at the reserve’s expense', () => {
    expect(scheduledBudget(999, 10)).toBe(899); // 999*0.9 = 899.1 -> floor 899
    expect(ondemandReserve(999, 10)).toBe(100); // 999 - 899
  });
});

describe('hasOndemandBudget (BR-008-20)', () => {
  it('on-demand spend is allowed up to, not at, the reserve', () => {
    expect(hasOndemandBudget({ scheduled: 900, ondemand: 99 }, 1_000, 10)).toBe(true);
    expect(hasOndemandBudget({ scheduled: 0, ondemand: 100 }, 1_000, 10)).toBe(false);
  });

  it('scheduled spend never reduces the on-demand reserve', () => {
    expect(hasOndemandBudget({ scheduled: 900, ondemand: 0 }, 1_000, 10)).toBe(true);
  });
});

describe('consumptionPct / crossedAlertThreshold (BR-008-21)', () => {
  it('computes consumption over the window as a percent of the whole quota', () => {
    expect(consumptionPct({ scheduled: 400, ondemand: 100 }, 1_000)).toBeCloseTo(50, 10);
    expect(totalUsed({ scheduled: 400, ondemand: 100 })).toBe(500);
  });

  it('a non-positive quota reads as zero consumption rather than dividing by zero', () => {
    expect(consumptionPct({ scheduled: 5, ondemand: 0 }, 0)).toBe(0);
  });

  it('raises at the configured percent, not a fixed one', () => {
    const usage = { scheduled: 650, ondemand: 50 }; // 70% exactly
    expect(crossedAlertThreshold(usage, 1_000, 70)).toBe(true);
    expect(crossedAlertThreshold(usage, 1_000, 71)).toBe(false);
  });
});

describe('projectedWindowUsage (BR-008-21)', () => {
  it('carries the run rate of the elapsed trading days across the whole window', () => {
    // Hand-computed: 420 used over 10 trading days -> 42/day * 21 days = 882.
    expect(projectedWindowUsage(420, 10, 21)).toBe(882);
  });

  it('rounds up, the conservative reading', () => {
    expect(projectedWindowUsage(100, 3, 21)).toBe(Math.ceil((100 / 3) * 21));
  });

  it('with no trading day elapsed there is no rate, so it reports what was used', () => {
    expect(projectedWindowUsage(7, 0, 21)).toBe(7);
  });
});

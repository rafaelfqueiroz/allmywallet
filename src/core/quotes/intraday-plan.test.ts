import { describe, expect, it } from 'vitest';
import { AssetId } from '@/core/shared/ids';
import {
  intradayFreshnessMinutes,
  intradaySpacingMinutes,
  planIntraday,
  type IntradayPlanInput,
} from './intraday-plan';

/** SPEC-008 BR-008-19/20/22 — hand-computed against the free plan. */
function ids(n: number): readonly AssetId[] {
  return Array.from({ length: n }, () => AssetId.generate());
}

function input(overrides: Partial<IntradayPlanInput> = {}): IntradayPlanInput {
  return {
    requestQuota: 1_000,
    ondemandReservePct: 10,
    tradingDaysInWindow: 21,
    usedInWindowBeforeToday: 0,
    usedToday: 0,
    providerRemaining: null,
    pollsPerAsset: 3,
    sessionMinutes: 420,
    cadenceFloorMinutes: 30,
    indexCallsPerDay: 1,
    indexCallPending: false,
    rankedAssetIds: ids(63),
    ...overrides,
  };
}

describe('planIntraday', () => {
  it('reference: 1000 quota, 10% reserve, 21 trading days, k=3 -> 13 assets, 140-minute spacing', () => {
    const plan = planIntraday(input());
    // Hand-computed: 1000 - 10% = 900; 900 / 21 = 42.86 -> 42/day; 42 - 1 index = 41;
    // 41 / 3 = 13.67 -> 13 assets; 420 / 3 = 140 minutes, above the 30-minute floor.
    expect(plan.scheduledShare).toBe(900);
    expect(plan.dailyAllowance).toBe(42);
    expect(plan.intradaySetSize).toBe(13);
    expect(plan.intradaySet).toHaveLength(13);
    expect(plan.spacingMinutes).toBe(140);
    expect(plan.todayCap).toBe(42);
    expect(plan.intradaySetSmallerThanPollingSet).toBe(true);
  });

  it('the intraday set is the head of the ranking, in order', () => {
    const ranked = ids(63);
    const plan = planIntraday(input({ rankedAssetIds: ranked }));
    expect(plan.intradaySet).toEqual(ranked.slice(0, 13));
  });

  it('canSpend holds below today’s cap and stops at it', () => {
    const plan = planIntraday(input());
    expect(plan.canSpend(0)).toBe(true);
    expect(plan.canSpend(41)).toBe(true);
    expect(plan.canSpend(42)).toBe(false);
  });

  it('the cadence floor wins over a short spread (BR-008-02): k=28 over 420 min is 15, floored to 30', () => {
    expect(planIntraday(input({ pollsPerAsset: 28 })).spacingMinutes).toBe(30);
  });

  it('fewer held assets than the set size: all are polled and no shortfall is reported', () => {
    const plan = planIntraday(input({ rankedAssetIds: ids(5) }));
    expect(plan.intradaySetSize).toBe(13);
    expect(plan.intradaySet).toHaveLength(5);
    expect(plan.intradaySetSmallerThanPollingSet).toBe(false);
  });

  it('exactly as many held assets as the set size is not a shortfall', () => {
    expect(planIntraday(input({ rankedAssetIds: ids(13) })).intradaySetSmallerThanPollingSet).toBe(
      false,
    );
  });

  it('zero trading days in the window does not divide by zero: the whole share is one day’s', () => {
    const plan = planIntraday(input({ tradingDaysInWindow: 0 }));
    expect(plan.dailyAllowance).toBe(900);
  });

  it('k larger than the allowance buys no asset at all', () => {
    const plan = planIntraday(input({ pollsPerAsset: 28, requestQuota: 20 }));
    // 20 - 10% = 18; 18 / 21 = 0 -> allowance 0 -> nothing to poll.
    expect(plan.dailyAllowance).toBe(0);
    expect(plan.intradaySetSize).toBe(0);
    expect(plan.intradaySet).toEqual([]);
    expect(plan.canSpend(0)).toBe(false);
  });

  it('an allowance smaller than k leaves a zero-size set although it is not zero', () => {
    // 100 quota: 90 / 21 = 4/day; 4 - 1 = 3; k = 28 -> 0 assets.
    const plan = planIntraday(input({ requestQuota: 100, pollsPerAsset: 28 }));
    expect(plan.dailyAllowance).toBe(4);
    expect(plan.intradaySetSize).toBe(0);
  });

  it('a window already spent: today may spend nothing, and the set size is still the steady one', () => {
    const plan = planIntraday(input({ usedInWindowBeforeToday: 900 }));
    expect(plan.todayCap).toBe(0);
    expect(plan.canSpend(0)).toBe(false);
    expect(plan.intradaySetSize).toBe(13);
  });

  it('a window nearly spent caps today at what is left of the scheduled share', () => {
    const plan = planIntraday(input({ usedInWindowBeforeToday: 880 }));
    expect(plan.todayCap).toBe(20); // 900 - 880, below the 42 allowance
  });

  it('overspent history never makes the cap negative', () => {
    expect(planIntraday(input({ usedInWindowBeforeToday: 5_000 })).todayCap).toBe(0);
  });

  it('BR-008-19: the provider’s remaining caps spending, less the on-demand reserve', () => {
    // remaining 130, reserve 100 -> 30 more scheduled requests on top of the 10 used today.
    const plan = planIntraday(input({ usedToday: 10, providerRemaining: 130 }));
    expect(plan.todayCap).toBe(40);
    expect(plan.canSpend(39)).toBe(true);
    expect(plan.canSpend(40)).toBe(false);
  });

  it('BR-008-19: a provider remaining below the reserve stops scheduled spending where it stands', () => {
    const plan = planIntraday(input({ usedToday: 7, providerRemaining: 60 }));
    expect(plan.todayCap).toBe(7);
    expect(plan.canSpend(7)).toBe(false);
  });

  it('BR-008-19: a provider remaining of zero stops spending', () => {
    expect(planIntraday(input({ providerRemaining: 0 })).canSpend(0)).toBe(false);
  });

  it('a generous provider remaining does not raise the cap above our own allowance', () => {
    expect(planIntraday(input({ providerRemaining: 1_000 })).todayCap).toBe(42);
  });

  it('a different quota and window flow through: 15,000/30 days with 21 trading days', () => {
    const plan = planIntraday(input({ requestQuota: 15_000, pollsPerAsset: 7 }));
    // 13500 / 21 = 642; 641 / 7 = 91 assets.
    expect(plan.dailyAllowance).toBe(642);
    expect(plan.intradaySetSize).toBe(91);
  });
});

describe('intraday spacing and freshness (BR-008-15/22) — one derivation', () => {
  const timing = { pollsPerAsset: 3, sessionMinutes: 420, cadenceFloorMinutes: 30 };

  it('freshness is the spacing plus the 5-minute cron', () => {
    expect(intradaySpacingMinutes(timing)).toBe(140);
    expect(intradayFreshnessMinutes(timing)).toBe(145);
  });

  it('the plan polls by exactly the spacing the freshness helper judges by', () => {
    const plan = planIntraday(input());
    expect(plan.spacingMinutes).toBe(intradaySpacingMinutes(timing));
  });

  it('the floor wins here too', () => {
    expect(intradayFreshnessMinutes({ ...timing, pollsPerAsset: 28 })).toBe(35);
  });
});

describe('the IBOV slot (BR-008-21, #271)', () => {
  it('polling leaves the index request its slot while it is pending; the index may take it', () => {
    const plan = planIntraday(input({ indexCallPending: true }));
    expect(plan.todayCap).toBe(42);
    expect(plan.pollCap).toBe(41);
    expect(plan.canSpend(40)).toBe(true);
    expect(plan.canSpend(41)).toBe(false);
    expect(plan.canSpendIndex(41)).toBe(true);
    expect(plan.canSpendIndex(42)).toBe(false);
  });

  it('once the index request is done, polling may use the whole cap', () => {
    const plan = planIntraday(input({ indexCallPending: false }));
    expect(plan.pollCap).toBe(42);
    expect(plan.canSpend(41)).toBe(true);
  });

  it('a spent day leaves no slot to reserve and the pending index cannot go negative', () => {
    const plan = planIntraday(input({ indexCallPending: true, usedInWindowBeforeToday: 900 }));
    expect(plan.pollCap).toBe(0);
    expect(plan.canSpendIndex(0)).toBe(false);
  });
});

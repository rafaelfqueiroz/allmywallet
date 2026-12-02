import { describe, expect, it } from 'vitest';
import { evaluateBudget } from './evaluate-budget';

/** SPEC-008 BR-008-21/22 — the operator-facing decision over the rolling window. */
describe('evaluateBudget', () => {
  const baseInput = {
    requestQuota: 1_000,
    budgetAlertPct: 70,
    tradingDaysElapsed: 21,
    tradingDaysInWindow: 21,
    intradaySetSize: 13,
    pollingSetSize: 13,
    providerUsed: null,
  };

  it('reports no alert and no shortfall when consumption is low and the set fits', () => {
    const result = evaluateBudget({ ...baseInput, usage: { scheduled: 100, ondemand: 10 } });
    expect(result.alertCrossed).toBe(false);
    expect(result.intradaySetShort).toBe(false);
    // Hand-computed: 110 / 1000 = 11%.
    expect(result.consumptionPct).toBeCloseTo(11, 10);
  });

  it('BR-008-21: crosses the alert threshold at 70% of the window quota', () => {
    const result = evaluateBudget({ ...baseInput, usage: { scheduled: 650, ondemand: 50 } });
    expect(result.alertCrossed).toBe(true);
  });

  it('BR-008-22: flags the intraday set being smaller than the polling set', () => {
    const result = evaluateBudget({
      ...baseInput,
      usage: { scheduled: 0, ondemand: 0 },
      intradaySetSize: 13,
      pollingSetSize: 63,
    });
    expect(result.intradaySetShort).toBe(true);
  });

  it('projects the window from the elapsed run rate', () => {
    const result = evaluateBudget({
      ...baseInput,
      usage: { scheduled: 400, ondemand: 20 },
      tradingDaysElapsed: 10,
    });
    // Hand-computed: 420 / 10 * 21 = 882.
    expect(result.projectedWindowUsage).toBe(882);
  });

  it('BR-008-19/21: the provider’s own count wins where it is higher than ours', () => {
    // We counted 110; brapi says 1000 - 0 = 1000 used (it counted refused calls we never saw).
    const result = evaluateBudget({
      ...baseInput,
      usage: { scheduled: 100, ondemand: 10 },
      providerUsed: 1_000,
    });
    expect(result.consumptionPct).toBe(100);
    expect(result.alertCrossed).toBe(true);
  });

  it('our own count wins where the provider reports less', () => {
    const result = evaluateBudget({
      ...baseInput,
      usage: { scheduled: 600, ondemand: 100 },
      providerUsed: 200,
    });
    expect(result.consumptionPct).toBe(70);
  });
});

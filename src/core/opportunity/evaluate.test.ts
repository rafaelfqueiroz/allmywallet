import { describe, expect, it } from 'vitest';
import { BusinessDate } from '@/core/shared/clock';
import { evaluateRule } from '@/core/opportunity/evaluate';
import { intradayFreshnessMinutes } from '@/core/quotes/intraday-plan';
import { aBound, aQuote, aRule, money } from '@/core/opportunity/test-support';

/**
 * SPEC-018 BR-018-11..16 — the pure state comparison.
 *
 * TS-04/TS-05: every expected value is hand-reasoned against the cited
 * business rule, never against `evaluateRule`'s own output.
 */

const TIMING = {
  sessionOpen: true,
  cadenceMinutes: 30,
  now: new Date('2026-03-16T13:00:00Z'),
  // 2026-03-16 is a Monday, so the previous trading day is Friday the 13th —
  // the oldest close that still counts as current (BR-018-16, daily tier).
  dailyQuoteFloor: BusinessDate.of('2026-03-13'),
};

describe('SPEC-008 BR-008-15 (#271) — an intraday-set quote is judged against its spacing, not the floor', () => {
  // quote cadence floor 30, k=3 over a 420-minute session: spacing 140, plus 5 of cron slack.
  const FRESHNESS = intradayFreshnessMinutes({
    pollsPerAsset: 3,
    sessionMinutes: 420,
    cadenceFloorMinutes: 30,
  });
  const timing = { ...TIMING, cadenceMinutes: FRESHNESS };
  const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
  const fetchedMinutesAgo = (minutes: number) =>
    aQuote({
      price: money('35'),
      fetchedAt: new Date(timing.now.getTime() - minutes * 60_000),
    });

  it('a quote 60 to 140 minutes old is still fresh in-session', () => {
    for (const minutes of [60, 100, 140, FRESHNESS]) {
      expect(evaluateRule(rule, fetchedMinutesAgo(minutes), timing).state).not.toBe('unknown');
    }
  });

  it('one minute past spacing + slack it is stale', () => {
    expect(FRESHNESS).toBe(145);
    expect(evaluateRule(rule, fetchedMinutesAgo(FRESHNESS + 1), timing)).toEqual({
      state: 'unknown',
    });
  });
});

describe('BR-018-16 — no usable quote reads unknown', () => {
  it('is unknown when no quote has ever been stored', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    expect(evaluateRule(rule, null, TIMING)).toEqual({ state: 'unknown' });
  });

  it('is unknown when the stored quote is stale beyond the cadence, during the session', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    // 31 minutes old against a 30-minute cadence, session open — SPEC-008's
    // isQuoteStale reports this as stale.
    const quote = aQuote({
      price: money('35'),
      fetchedAt: new Date('2026-03-16T12:28:00Z'),
    });
    expect(evaluateRule(rule, quote, TIMING)).toEqual({ state: 'unknown' });
  });

  it('is never carried forward from the last real state — the result names only "unknown"', () => {
    const rule = aRule({
      lower: aBound('30', 'buy'),
      upper: aBound('40', 'sell'),
      lastState: 'sell',
    });
    expect(evaluateRule(rule, null, TIMING)).toEqual({ state: 'unknown' });
  });

  it('reuses SPEC-008 DL-008-03: outside the session, an old quote is not stale', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({ fetchedAt: new Date('2026-03-13T12:00:00Z') }); // days old
    const outsideSession = { ...TIMING, sessionOpen: false };
    // Friday's price is still the price the whole product shows on a
    // Saturday — same reasoning `pollHeldAsset` relies on.
    const result = evaluateRule(rule, quote, outsideSession);
    expect(result.state).not.toBe('unknown');
  });

  /**
   * BR-018-02 admits Tesouro Direto, and Tesouro Direto is never polled
   * intraday (SPEC-008 BR-008-11) — its only price is the daily close
   * `tesouro.sync` writes. Before the tier existed, a rule on a Tesouro title
   * read `unknown` from half an hour into every session and stayed there
   * forever, while *Patrimônio* priced the same holding from the same row
   * without qualification. The rule was accepted, shown, and could never
   * fire.
   */
  it('a daily-tier close is not timed against the intraday cadence (BR-018-02/14)', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    // Friday's published close, read during Monday's open session — days
    // beyond `cadenceMinutes`, and correct: it is the newest close that can
    // exist, since `tesouro.sync` runs after the close it publishes.
    const close = aQuote({
      tier: 'daily',
      price: money('29'),
      quotedAt: new Date('2026-03-13T12:00:00Z'),
      fetchedAt: new Date('2026-03-13T12:00:00Z'),
      source: 'tesouro_transparente',
    });

    const result = evaluateRule(rule, close, TIMING);

    expect(result.state).toBe('buy');
    expect(result).toMatchObject({ matched: 'lower' });
  });

  it('a daily close older than the last trading day reads unknown (BR-018-16)', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    // Three weeks old — a `tesouro.sync` that has been dead-lettering. Before
    // the daily tier had a staleness test of its own, this rendered a
    // confident "compra" and sent an email over a three-week-old price.
    const close = aQuote({
      tier: 'daily',
      price: money('29'),
      quotedAt: new Date('2026-02-20T12:00:00Z'),
      fetchedAt: new Date('2026-02-20T12:00:00Z'),
      source: 'tesouro_transparente',
    });

    expect(evaluateRule(rule, close, TIMING)).toEqual({ state: 'unknown' });
  });

  it('an intraday quote of the same age *is* stale, which is what the tier distinguishes', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({
      tier: 'intraday',
      price: money('29'),
      fetchedAt: new Date('2026-03-15T00:00:00Z'),
    });

    expect(evaluateRule(rule, quote, TIMING)).toEqual({ state: 'unknown' });
  });
});

describe('BR-018-12 — a price exactly on a bound matches that bound', () => {
  it('"below R$ 30 = buy" fires at exactly R$ 30,00', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({ price: money('30') });
    const result = evaluateRule(rule, quote, TIMING);
    expect(result).toEqual({ state: 'buy', matched: 'lower', threshold: money('30'), quote });
  });

  it('the same price under a "below R$ 30 = sell" rule produces sell instead', () => {
    const rule = aRule({ lower: aBound('30', 'sell'), upper: aBound('40', 'buy') });
    const quote = aQuote({ price: money('30') });
    const result = evaluateRule(rule, quote, TIMING);
    expect(result.state).toBe('sell');
    expect(result.state).not.toBe(
      evaluateRule(
        aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') }),
        quote,
        TIMING,
      ).state,
    );
  });

  it('"above R$ 40 = sell" fires at exactly R$ 40,00', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({ price: money('40') });
    const result = evaluateRule(rule, quote, TIMING);
    expect(result).toEqual({ state: 'sell', matched: 'upper', threshold: money('40'), quote });
  });

  it('below the lower bound also matches lower (not just exactly on it)', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({ price: money('10') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('buy');
  });

  it('above the upper bound also matches upper', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: aBound('40', 'sell') });
    const quote = aQuote({ price: money('100') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('sell');
  });
});

describe('BR-018-07/12 — the default state applies strictly between the bounds', () => {
  it('reads the default state just above the lower bound', () => {
    const rule = aRule({
      lower: aBound('30', 'buy'),
      upper: aBound('40', 'sell'),
      defaultState: 'hold',
    });
    const quote = aQuote({ price: money('30.01') });
    const result = evaluateRule(rule, quote, TIMING);
    expect(result).toEqual({ state: 'hold', matched: 'default', threshold: null, quote });
  });

  it('reads the default state just below the upper bound', () => {
    const rule = aRule({
      lower: aBound('30', 'buy'),
      upper: aBound('40', 'sell'),
      defaultState: 'hold',
    });
    const quote = aQuote({ price: money('39.99') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('hold');
  });

  it('a non-hold default state is honoured too', () => {
    const rule = aRule({
      lower: aBound('30', 'buy'),
      upper: aBound('40', 'sell'),
      defaultState: 'sell',
    });
    const quote = aQuote({ price: money('35') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('sell');
  });
});

describe('a rule with only one bound set', () => {
  it('reads the default state above a lone lower bound', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: null, defaultState: 'hold' });
    const quote = aQuote({ price: money('1000') });
    const result = evaluateRule(rule, quote, TIMING);
    expect(result).toEqual({ state: 'hold', matched: 'default', threshold: null, quote });
  });

  it('still matches a lone lower bound at the threshold', () => {
    const rule = aRule({ lower: aBound('30', 'buy'), upper: null });
    const quote = aQuote({ price: money('30') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('buy');
  });

  it('reads the default state below a lone upper bound', () => {
    const rule = aRule({ lower: null, upper: aBound('40', 'sell'), defaultState: 'hold' });
    const quote = aQuote({ price: money('1') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('hold');
  });

  it('still matches a lone upper bound at the threshold', () => {
    const rule = aRule({ lower: null, upper: aBound('40', 'sell') });
    const quote = aQuote({ price: money('40') });
    expect(evaluateRule(rule, quote, TIMING).state).toBe('sell');
  });
});

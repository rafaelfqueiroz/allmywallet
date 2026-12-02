import { describe, expect, it } from 'vitest';
import { BusinessDate } from '@/core/shared/clock';
import { officialCloseIsNewerThanQuote, officialCloseIsShown } from './price-tier';

const d = (value: string) => BusinessDate.of(value);

describe('officialCloseIsShown (BR-008-24)', () => {
  it('a close newer than the quote is shown over it', () => {
    expect(officialCloseIsShown(new Date('2026-11-27T17:00:00Z'), d('2026-12-01'))).toBe(true);
  });

  it('on the same São Paulo day the official close supersedes the quote (BR-008-09)', () => {
    expect(officialCloseIsShown(new Date('2026-12-01T18:00:00Z'), d('2026-12-01'))).toBe(true);
  });

  it('a quote from a later day than the close keeps the quote', () => {
    expect(officialCloseIsShown(new Date('2026-12-02T14:00:00Z'), d('2026-12-01'))).toBe(false);
  });

  it('the quote’s day is the São Paulo one: 21:30 UTC on the 1st is still the 1st, 02:00 UTC on the 2nd is the 1st too', () => {
    expect(officialCloseIsShown(new Date('2026-12-02T02:00:00Z'), d('2026-12-01'))).toBe(true);
  });

  it('with no close there is nothing to show but the quote; with no quote, only the close', () => {
    expect(officialCloseIsShown(new Date('2026-12-02T14:00:00Z'), null)).toBe(false);
    expect(officialCloseIsShown(null, null)).toBe(false);
    expect(officialCloseIsShown(null, d('2026-12-01'))).toBe(true);
  });
});

describe('officialCloseIsNewerThanQuote (BR-008-24 header tier)', () => {
  it('only a later day than the quote qualifies; the same day keeps the quote stamp', () => {
    expect(officialCloseIsNewerThanQuote(new Date('2026-11-27T17:00:00Z'), d('2026-12-01'))).toBe(
      true,
    );
    expect(officialCloseIsNewerThanQuote(new Date('2026-12-01T17:00:00Z'), d('2026-12-01'))).toBe(
      false,
    );
    expect(officialCloseIsNewerThanQuote(new Date('2026-12-02T14:00:00Z'), d('2026-12-01'))).toBe(
      false,
    );
  });

  it('with no quote the close is the tier; with no close there is none', () => {
    expect(officialCloseIsNewerThanQuote(null, d('2026-12-01'))).toBe(true);
    expect(officialCloseIsNewerThanQuote(new Date(), null)).toBe(false);
  });
});

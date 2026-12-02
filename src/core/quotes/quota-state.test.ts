import { describe, expect, it } from 'vitest';
import { domainError } from '@/core/shared/domain-error';
import {
  QuotaContextKey,
  holdUntil,
  isHoldActive,
  quotaReportFromError,
  bindingProviderRemaining,
  refusalHoldUntil,
  retryAfterSecondsFromError,
} from './quota-state';

const NOW = new Date('2026-12-02T15:00:00Z');

describe('holdUntil (BR-008-27)', () => {
  it('holds until the later of retry-after and the next open: retry-after longer', () => {
    // 34,078 s = 9h 27m 58s after 15:00Z -> 00:27:58Z next day; the open is 13:00Z.
    expect(holdUntil(NOW, 34078, new Date('2026-12-03T13:00:00Z'))).toEqual(
      new Date('2026-12-03T13:00:00Z'),
    );
    // ...and when retry-after reaches past the open, it wins.
    expect(holdUntil(NOW, 200_000, new Date('2026-12-03T13:00:00Z'))).toEqual(
      new Date(NOW.getTime() + 200_000_000),
    );
  });

  it('without retry-after it holds until the next open', () => {
    expect(holdUntil(NOW, undefined, new Date('2026-12-03T13:00:00Z'))).toEqual(
      new Date('2026-12-03T13:00:00Z'),
    );
  });

  it('a zero retry-after is ignored the same way', () => {
    expect(holdUntil(NOW, 0, new Date('2026-12-03T13:00:00Z'))).toEqual(
      new Date('2026-12-03T13:00:00Z'),
    );
  });

  it('without a next open it holds on retry-after alone', () => {
    expect(holdUntil(NOW, 60, null)).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it('with neither it still holds, for a day, never zero', () => {
    expect(holdUntil(NOW, undefined, null)).toEqual(new Date('2026-12-03T15:00:00Z'));
  });
});

describe('isHoldActive', () => {
  it('is active only while the instant is ahead', () => {
    expect(isHoldActive(null, NOW)).toBe(false);
    expect(isHoldActive(new Date(NOW.getTime() + 1), NOW)).toBe(true);
    expect(isHoldActive(NOW, NOW)).toBe(false);
    expect(isHoldActive(new Date(NOW.getTime() - 1), NOW)).toBe(false);
  });
});

describe('quota report and retry-after from an error', () => {
  it('reads the flattened context back', () => {
    const error = domainError('X', {
      [QuotaContextKey.LIMIT]: 1000,
      [QuotaContextKey.REMAINING]: 0,
      [QuotaContextKey.WINDOW]: 'rolling-30d',
      [QuotaContextKey.RETRY_AFTER_SECONDS]: 5,
    });
    expect(quotaReportFromError(error)).toEqual({
      limit: 1000,
      remaining: 0,
      window: 'rolling-30d',
    });
    expect(retryAfterSecondsFromError(error)).toBe(5);
  });

  it('is undefined when the context carries none, or carries the wrong types', () => {
    expect(quotaReportFromError(domainError('X', { ticker: 'A' }))).toBeUndefined();
    const wrong = domainError('X', {
      [QuotaContextKey.LIMIT]: 'many',
      [QuotaContextKey.RETRY_AFTER_SECONDS]: Number.NaN,
    });
    expect(quotaReportFromError(wrong)).toBeUndefined();
    expect(retryAfterSecondsFromError(wrong)).toBeUndefined();
  });

  it('a partial report keeps what exists', () => {
    expect(quotaReportFromError(domainError('X', { [QuotaContextKey.REMAINING]: 3 }))).toEqual({
      remaining: 3,
    });
  });
});

describe('refusalHoldUntil (BR-008-27)', () => {
  const nextOpen = new Date('2026-12-03T13:00:00Z');

  it('quota exhausted (remaining 0): holds to the later of retry-after and the next open', () => {
    expect(refusalHoldUntil(NOW, { remaining: 0 }, 34078, nextOpen)).toEqual(nextOpen);
  });

  it('remaining absent counts as exhausted — nothing says otherwise', () => {
    expect(refusalHoldUntil(NOW, undefined, 60, nextOpen)).toEqual(nextOpen);
    expect(refusalHoldUntil(NOW, { limit: 1000 }, undefined, nextOpen)).toEqual(nextOpen);
  });

  it('quota left (the per-minute limit): holds for retry-after alone', () => {
    expect(refusalHoldUntil(NOW, { remaining: 612 }, 45, nextOpen)).toEqual(
      new Date(NOW.getTime() + 45_000),
    );
  });

  it('quota left and no retry-after: 60 seconds', () => {
    expect(refusalHoldUntil(NOW, { remaining: 612 }, undefined, nextOpen)).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
    expect(refusalHoldUntil(NOW, { remaining: 1 }, 0, nextOpen)).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
  });
});

describe('bindingProviderRemaining (BR-008-19)', () => {
  const sameDay = (instant: Date) => instant.toISOString().startsWith('2026-12-02');
  const bind = (observation: Parameters<typeof bindingProviderRemaining>[0]) =>
    bindingProviderRemaining(observation, NOW, 30, 100, sameDay);

  it('a report from today is authoritative whatever it says', () => {
    expect(bind({ remaining: 400, observedAt: NOW })).toBe(400);
  });

  it('an earlier day’s report at or below the reserve still binds, until a newer one replaces it', () => {
    const yesterday = new Date('2026-12-01T15:00:00Z');
    expect(bind({ remaining: 100, observedAt: yesterday })).toBe(100);
    expect(bind({ remaining: 0, observedAt: yesterday })).toBe(0);
  });

  it('an earlier day’s report with room above the reserve is ignored', () => {
    expect(bind({ remaining: 101, observedAt: new Date('2026-12-01T15:00:00Z') })).toBeNull();
  });

  it('a binding report expires once it is as old as the window', () => {
    expect(bind({ remaining: 0, observedAt: new Date('2026-11-03T15:00:00Z') })).toBe(0); // 29 days
    expect(bind({ remaining: 0, observedAt: new Date('2026-11-02T15:00:00Z') })).toBeNull(); // 30 days
  });

  it('is null with no observation or no remaining count', () => {
    expect(bind(null)).toBeNull();
    expect(bind({ limit: 1000, observedAt: NOW })).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { BusinessDate } from '@/core/shared/clock';
import { addDays, countTradingDays, nextSessionOpen } from './trading-days';

const d = (value: string) => BusinessDate.of(value);
const weekdaysOnly = (date: BusinessDate) => {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6;
};

describe('addDays', () => {
  it('crosses month and year boundaries and goes backwards', () => {
    expect(addDays(d('2026-12-02'), 30)).toBe('2027-01-01');
    expect(addDays(d('2026-03-01'), -1)).toBe('2026-02-28');
    expect(addDays(d('2026-03-16'), 0)).toBe('2026-03-16');
  });
});

describe('countTradingDays (BR-008-22)', () => {
  it('counts 30 days from a Wednesday, weekdays only: 22', () => {
    // 2026-12-02 is a Wednesday; 30 days -> 4 weeks (20 weekdays) + Wed, Thu = 22.
    expect(countTradingDays(weekdaysOnly, d('2026-12-02'), 30)).toBe(22);
  });

  it('honours the calendar’s own holidays', () => {
    const holiday = d('2026-12-24');
    const isTradingDay = (date: BusinessDate) => weekdaysOnly(date) && date !== holiday;
    expect(countTradingDays(isTradingDay, d('2026-12-02'), 30)).toBe(21);
  });

  it('a window of zero days has none', () => {
    expect(countTradingDays(weekdaysOnly, d('2026-12-02'), 0)).toBe(0);
  });
});

describe('nextSessionOpen (BR-008-27)', () => {
  const session = (date: BusinessDate) =>
    weekdaysOnly(date) ? { openUtc: new Date(`${date}T13:00:00Z`) } : undefined;

  it('mid-session, the next open is the following trading day’s', () => {
    expect(nextSessionOpen(session, new Date('2026-12-02T15:00:00Z'), d('2026-12-02'))).toEqual(
      new Date('2026-12-03T13:00:00Z'),
    );
  });

  it('before today’s open, the next open is today’s', () => {
    expect(nextSessionOpen(session, new Date('2026-12-02T08:00:00Z'), d('2026-12-02'))).toEqual(
      new Date('2026-12-02T13:00:00Z'),
    );
  });

  it('on a Friday evening it skips the weekend', () => {
    expect(nextSessionOpen(session, new Date('2026-12-04T21:00:00Z'), d('2026-12-04'))).toEqual(
      new Date('2026-12-07T13:00:00Z'),
    );
  });

  it('a calendar with no session in two weeks yields null', () => {
    expect(
      nextSessionOpen(() => undefined, new Date('2026-12-02T08:00:00Z'), d('2026-12-02')),
    ).toBe(null);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/db/schema';
import { BusinessDate, FakeClock } from '@/core/shared/clock';
import { Money } from '@/core/shared/money';
import { domainError } from '@/core/shared/domain-error';
import { err, ok } from '@/core/shared/result';
import { DrizzleAssetCatalogRepository } from '@/adapters/db/asset-catalog-repository';
import { DrizzleQuoteRepository } from '@/adapters/db/quote-repository';
import { DrizzleQuoteBudgetCounter } from '@/adapters/db/quote-budget-counter';
import { DrizzleQuoteRuntimeState } from '@/adapters/db/quote-runtime-state';
import { DrizzleIndexSeriesRepository } from '@/adapters/db/index-series-repository';
import { QuoteProviderErrorCode, type Asset } from '@/core/quotes/ports';
import { QuotaContextKey } from '@/core/quotes/quota-state';
import {
  FakeHeldAssetsPort,
  FakePollingPriority,
  FakeQuoteProvider,
  FakeTradingCalendar,
} from '@/core/quotes/test-support';
import { handleQuotesPoll, type QuotesHandlerDeps } from '@/worker/handlers/quotes';
import { handleBcbSync } from '@/worker/handlers/bcb';
import { applyMigrations, startTestDatabase, type TestDatabase } from '../support/postgres';
import { resetConfigState } from '../support/reset';

/**
 * SPEC-008 BR-008-19..24/27 (#271) — the rolling-window intraday plan, end to
 * end through `handleQuotesPoll`: real Postgres for the counter, the quote
 * store and the persisted hold; a fake clock/calendar/provider for time and
 * the network (TS-26). Every number below is hand-computed from the defaults
 * (quota 1000, 10% reserve, 30-day window, k = 3, 420-minute session).
 */

/** 2026-03-16 (Monday) through 2026-04-14: 22 weekdays in the 30-day window. */
function windowTradingDays(): string[] {
  const days: string[] = [];
  for (let offset = 0; offset < 30; offset += 1) {
    const date = new Date(Date.UTC(2026, 2, 16 + offset));
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) days.push(date.toISOString().slice(0, 10));
  }
  return days;
}

// Hand-computed: 900 scheduled / 22 trading days = 40 a day; 40 - 1 (IBOV) = 39; 39 / 3 = 13 assets;
// 420 / 3 = 140 minutes between polls of one asset.
const DAILY_ALLOWANCE = 40;
const SET_SIZE = 13;
const SPACING_MINUTES = 140;

describe('SPEC-008 quotes.poll — rolling quota, intraday set, refusal hold (integration)', () => {
  let database: TestDatabase;
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let catalog: DrizzleAssetCatalogRepository;
  let assets: Asset[];

  const TRUNCATE =
    'TRUNCATE quote_budget_usage, quote_budget_daily, index_series, price_quote_gaps, price_quotes, latest_quotes, assets RESTART IDENTITY CASCADE';

  beforeAll(async () => {
    database = await startTestDatabase();
    await applyMigrations(database.migrationUrl);
    pool = new Pool({ connectionString: database.appUrl, max: 1 });
    db = drizzle(pool, { schema });
    catalog = new DrizzleAssetCatalogRepository(db);
  }, 180_000);

  afterAll(async () => {
    await truncate();
    await resetConfigState(database.migrationUrl);
    await pool.end();
    await database.stop();
  });

  async function truncate(): Promise<void> {
    const migratorPool = new Pool({ connectionString: database.migrationUrl, max: 1 });
    try {
      await migratorPool.query(TRUNCATE);
    } finally {
      await migratorPool.end();
    }
  }

  beforeEach(async () => {
    await truncate();
    await resetConfigState(database.migrationUrl);
    assets = [];
  });

  async function seedAssets(count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const code = `ST${String(i).padStart(2, '0')}3`;
      assets.push(await catalog.upsertByCode({ code, name: code, assetClass: 'stock' }));
    }
  }

  function quoteOf(ticker: string) {
    return ok({
      ticker,
      price: Money.fromString('10.00'),
      quotedAt: new Date(),
      source: 'brapi_free',
    });
  }

  function acceptingProvider(): FakeQuoteProvider {
    const provider = new FakeQuoteProvider();
    for (const asset of assets) provider.set(asset.code, () => quoteOf(asset.code));
    return provider;
  }

  function depsAt(
    instant: string,
    provider: FakeQuoteProvider,
    extra: Partial<QuotesHandlerDeps> = {},
  ): Partial<QuotesHandlerDeps> {
    const calendar = new FakeTradingCalendar(windowTradingDays());
    calendar.sessionOpenOverride = true;
    const priority = new FakePollingPriority();
    // Rank by position value descending: ST00 is the largest.
    assets.forEach((asset, index) =>
      priority.set(asset.code, { marketValue: String(1_000_000 - index) }),
    );
    return {
      database: db,
      clock: new FakeClock(instant),
      calendar,
      catalog,
      repository: new DrizzleQuoteRepository(db),
      budgetCounter: new DrizzleQuoteBudgetCounter(db),
      heldAssets: new FakeHeldAssetsPort(assets.map((a) => a.id)),
      priority,
      provider,
      failedAttempts: new Map(),
      enqueueOpportunityEvaluation: async () => {},
      ...extra,
    };
  }

  const usageOn = async (date: string) => {
    const day = BusinessDate.of(date);
    return new DrizzleQuoteBudgetCounter(db).usageBetween(day, day);
  };

  it('BR-008-22: with 63 held assets only the top 13 are polled, ranked by position value', async () => {
    await seedAssets(63);
    const provider = acceptingProvider();

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    expect(provider.callCount).toBe(SET_SIZE);
    expect(provider.calledTickers).toEqual(assets.slice(0, SET_SIZE).map((a) => a.code));
    // BR-008-21: every one of those requests is counted.
    expect((await usageOn('2026-03-16')).scheduled).toBe(SET_SIZE);
  });

  it('BR-008-22: an asset with an active watch rule outranks a larger position', async () => {
    await seedAssets(63);
    const provider = acceptingProvider();
    const deps = depsAt('2026-03-16T14:00:00Z', provider);
    const priority = new FakePollingPriority();
    assets.forEach((asset, index) =>
      priority.set(asset.code, { marketValue: String(1_000_000 - index) }),
    );
    const smallest = assets[62];
    if (!smallest) throw new Error('setup failed');
    priority.set(smallest.code, { watched: true, marketValue: '1' });

    await handleQuotesPoll({ ...deps, priority });

    expect(provider.calledTickers[0]).toBe(smallest.code);
    expect(provider.callCount).toBe(SET_SIZE);
    expect(provider.calledTickers).not.toContain(assets[12]?.code);
  });

  it('BR-008-22: each asset is polled k=3 times spread over the session, and a day never exceeds its allowance', async () => {
    await seedAssets(63);
    const provider = acceptingProvider();
    const failedAttempts = new Map();

    // The 5-minute cron over a 10:00-17:00 São Paulo session (13:00Z-20:00Z).
    for (let minute = 0; minute < 420; minute += 5) {
      const instant = new Date(Date.UTC(2026, 2, 16, 13, minute));
      await handleQuotesPoll(depsAt(instant.toISOString(), provider, { failedAttempts }));
    }

    // Three rounds: at open, ~140 and ~280 minutes later (the cron's 5-minute grid
    // makes it 140/280 exactly, since 140 is a multiple of 5).
    expect(provider.callCount).toBe(SET_SIZE * 3);
    for (const asset of assets.slice(0, SET_SIZE)) {
      expect(provider.calledTickers.filter((t) => t === asset.code)).toHaveLength(3);
    }
    const spent = (await usageOn('2026-03-16')).scheduled;
    expect(spent).toBe(39);
    expect(spent).toBeLessThanOrEqual(DAILY_ALLOWANCE);
  });

  it('BR-008-22: a day stops polling once its allowance is spent', async () => {
    await seedAssets(63);
    const counter = new DrizzleQuoteBudgetCounter(db);
    // 38 already spent: polling may reach 39, because the 40th is the IBOV request's slot.
    for (let i = 0; i < DAILY_ALLOWANCE - 2; i += 1) {
      await counter.increment(BusinessDate.of('2026-03-16'), 'scheduled');
    }
    const provider = acceptingProvider();

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    expect(provider.callCount).toBe(1);
    expect((await usageOn('2026-03-16')).scheduled).toBe(DAILY_ALLOWANCE - 1);

    // The slot is still there for bcb.sync: the IBOV request goes out.
    const ibov = new FakeQuoteProvider();
    ibov.set('^BVSP', () => quoteOf('^BVSP'));
    await handleBcbSync({
      database: db,
      clock: new FakeClock('2026-03-16T21:00:00Z'),
      calendar: new FakeTradingCalendar(windowTradingDays()),
      indexSeriesRepository: new DrizzleIndexSeriesRepository(db),
      provider: { fetchSeries: async () => ok([]) },
      quoteProvider: ibov,
    });
    expect(ibov.callCount).toBe(1);
    expect((await usageOn('2026-03-16')).scheduled).toBe(DAILY_ALLOWANCE);
  });

  it('BR-008-27: a failing asset is not re-requested every cycle, and every attempt is counted', async () => {
    await seedAssets(2);
    const provider = new FakeQuoteProvider();
    provider.set('ST003', () => err(domainError(QuoteProviderErrorCode.UNAVAILABLE, {})));
    provider.set('ST013', () => quoteOf('ST013'));
    const failedAttempts = new Map();

    for (const minute of [0, 5, 10, 15]) {
      await handleQuotesPoll(
        depsAt(new Date(Date.UTC(2026, 2, 16, 13, minute)).toISOString(), provider, {
          failedAttempts,
        }),
      );
    }
    expect(provider.calledTickers.filter((t) => t === 'ST003')).toHaveLength(1);
    expect(provider.calledTickers.filter((t) => t === 'ST013')).toHaveLength(1);

    // After its spacing the failed asset is due again.
    await handleQuotesPoll(
      depsAt(new Date(Date.UTC(2026, 2, 16, 13, SPACING_MINUTES + 5)).toISOString(), provider, {
        failedAttempts,
      }),
    );
    expect(provider.calledTickers.filter((t) => t === 'ST003')).toHaveLength(2);
    expect((await usageOn('2026-03-16')).scheduled).toBe(4); // 2 + 2, failures counted
  });

  it('BR-008-27: a 429 holds every request — zero calls over the following cycles, even after a restart', async () => {
    await seedAssets(63);
    const provider = new FakeQuoteProvider();
    provider.set('ST003', () =>
      err(
        domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
          [QuotaContextKey.RETRY_AFTER_SECONDS]: 34078,
          [QuotaContextKey.LIMIT]: 1000,
          [QuotaContextKey.REMAINING]: 0,
          [QuotaContextKey.WINDOW]: 'rolling-30d',
        }),
      ),
    );

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    // The first refusal ended the cycle: one request sent, none after it.
    expect(provider.callCount).toBe(1);
    expect((await usageOn('2026-03-16')).scheduled).toBe(1); // counted although refused

    const state = new DrizzleQuoteRuntimeState(db);
    // max(now + 34,078 s, next open) = next open is 2026-03-17T13:00Z; 14:00Z + 9h28m is 23:27:58Z the same day.
    expect(await state.getHoldUntil()).toEqual(new Date('2026-03-17T13:00:00.000Z'));
    expect(await state.getProviderQuota()).toMatchObject({ limit: 1000, remaining: 0 });

    // Many cycles later, the rest of today and tomorrow's pre-open: still nothing sent.
    // A fresh `failedAttempts` map and fresh deps per cycle: nothing in memory survives.
    for (const instant of [
      '2026-03-16T14:05:00Z',
      '2026-03-16T15:00:00Z',
      '2026-03-16T19:55:00Z',
    ]) {
      await handleQuotesPoll(depsAt(instant, provider));
    }
    expect(provider.callCount).toBe(1);

    // Tomorrow's open: the hold has passed, so polling resumes.
    provider.set('ST003', () => quoteOf('ST003'));
    await handleQuotesPoll(depsAt('2026-03-17T13:00:00Z', provider));
    expect(provider.callCount).toBeGreaterThan(1);
    expect(await state.getHoldUntil()).toBeNull(); // the expired hold was cleared
  });

  it('BR-008-27: a 429 with quota left (brapi’s per-minute limit) holds for retry-after alone and ends the cycle', async () => {
    await seedAssets(63);
    const provider = new FakeQuoteProvider();
    provider.set('ST003', () =>
      err(
        domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
          [QuotaContextKey.RETRY_AFTER_SECONDS]: 45,
          [QuotaContextKey.REMAINING]: 612,
        }),
      ),
    );

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));
    expect(provider.callCount).toBe(1); // the rest of the cycle was skipped

    const state = new DrizzleQuoteRuntimeState(db);
    expect(await state.getHoldUntil()).toEqual(new Date('2026-03-16T14:00:45.000Z'));

    // Inside the 45 seconds: nothing. After them: polling resumes the same day.
    await handleQuotesPoll(depsAt('2026-03-16T14:00:30Z', provider));
    expect(provider.callCount).toBe(1);
    provider.set('ST003', () => quoteOf('ST003'));
    await handleQuotesPoll(depsAt('2026-03-16T14:05:00Z', provider));
    expect(provider.callCount).toBeGreaterThan(1);
  });

  it('BR-008-27: a 429 with no retry-after and quota left holds 60 seconds', async () => {
    await seedAssets(2);
    const provider = new FakeQuoteProvider();
    provider.set('ST003', () =>
      err(domainError(QuoteProviderErrorCode.QUOTA_REFUSED, { [QuotaContextKey.REMAINING]: 5 })),
    );
    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));
    expect(await new DrizzleQuoteRuntimeState(db).getHoldUntil()).toEqual(
      new Date('2026-03-16T14:01:00.000Z'),
    );
  });

  it('BR-008-27: a long retry-after (21 days) holds across the following sessions, then polling resumes', async () => {
    await seedAssets(63);
    const provider = new FakeQuoteProvider();
    provider.set('ST003', () =>
      err(
        domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
          [QuotaContextKey.RETRY_AFTER_SECONDS]: 21 * 24 * 3600,
          [QuotaContextKey.REMAINING]: 0,
        }),
      ),
    );
    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));
    expect(provider.callCount).toBe(1);
    expect(await new DrizzleQuoteRuntimeState(db).getHoldUntil()).toEqual(
      new Date('2026-04-06T14:00:00.000Z'),
    );

    // Every weekday session in between, three cycles each: not one request.
    for (let day = 17; day <= 30; day += 1) {
      for (const hour of ['13:00', '15:30', '19:55']) {
        await handleQuotesPoll(depsAt(`2026-03-${day}T${hour}:00Z`, provider));
      }
    }
    for (const day of ['01', '02', '03']) {
      await handleQuotesPoll(depsAt(`2026-04-${day}T14:00:00Z`, provider));
    }
    await handleQuotesPoll(depsAt('2026-04-06T13:59:00Z', provider)); // a minute before it ends
    expect(provider.callCount).toBe(1);

    provider.set('ST003', () => quoteOf('ST003'));
    await handleQuotesPoll(depsAt('2026-04-06T14:05:00Z', provider)); // five minutes past
    expect(provider.callCount).toBeGreaterThan(1);
  });

  it('BR-008-19: the provider’s remaining count is re-applied after every response, not only at the start', async () => {
    await seedAssets(63);
    const provider = new FakeQuoteProvider();
    // The provider's own countdown: 105 left after the first request, one fewer each time.
    // 100 of it is the on-demand reserve, so 5 more scheduled requests fit after the first.
    let remaining = 106;
    for (const asset of assets) {
      provider.set(asset.code, () => {
        remaining -= 1;
        return ok({
          ticker: asset.code,
          price: Money.fromString('10.00'),
          quotedAt: new Date(),
          source: 'brapi_free',
          quota: { limit: 1000, remaining },
        });
      });
    }

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    // First request leaves 105: spent 1, plus 5 above the reserve = 6 in the day.
    expect(provider.callCount).toBe(6);
  });

  it('BR-008-19: yesterday’s report at or below the reserve still binds until a newer one arrives, and expires with the window', async () => {
    await seedAssets(63);
    const state = new DrizzleQuoteRuntimeState(db);
    await state.setProviderQuota({
      limit: 1000,
      remaining: 40,
      observedAt: new Date('2026-03-13T20:00:00Z'),
    });

    const blocked = acceptingProvider();
    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', blocked));
    expect(blocked.callCount).toBe(0);

    // 30 days later the quota it described has rolled off.
    const free = acceptingProvider();
    await handleQuotesPoll(depsAt('2026-04-13T14:00:00Z', free));
    expect(free.callCount).toBeGreaterThan(0);
  });

  it('a hold that has ended also drops the quota report it left, so a stale remaining 0 cannot linger', async () => {
    await seedAssets(63);
    const state = new DrizzleQuoteRuntimeState(db);
    await state.setProviderQuota({
      limit: 1000,
      remaining: 0,
      observedAt: new Date('2026-03-13T20:00:00Z'),
    });
    await state.setHoldUntil(new Date('2026-03-16T13:00:00Z'), 'test');
    const provider = acceptingProvider();

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    expect(provider.callCount).toBe(SET_SIZE);
  });

  it('BR-008-19: the provider-reported remaining count caps spending, less the on-demand reserve', async () => {
    await seedAssets(63);
    const state = new DrizzleQuoteRuntimeState(db);
    // Observed earlier today: 103 left. Reserve is 100, so 3 more scheduled requests —
    // one of which is the IBOV request's slot, still to come today.
    await state.setProviderQuota({
      limit: 1000,
      remaining: 103,
      window: 'rolling-30d',
      observedAt: new Date('2026-03-16T13:00:00Z'),
    });
    const provider = acceptingProvider();

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    expect(provider.callCount).toBe(2);
  });

  it('BR-008-19: an earlier day’s remaining count with room above the reserve is ignored', async () => {
    await seedAssets(63);
    const state = new DrizzleQuoteRuntimeState(db);
    await state.setProviderQuota({
      limit: 1000,
      remaining: 500,
      observedAt: new Date('2026-03-13T14:00:00Z'),
    });
    const provider = acceptingProvider();

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    expect(provider.callCount).toBe(SET_SIZE);
  });

  it('BR-008-19: the poll persists the provider quota from its last response', async () => {
    await seedAssets(2);
    const provider = new FakeQuoteProvider();
    for (const asset of assets) {
      provider.set(asset.code, () =>
        ok({
          ticker: asset.code,
          price: Money.fromString('10.00'),
          quotedAt: new Date(),
          source: 'brapi_free',
          quota: { limit: 1000, remaining: 777, window: 'rolling-30d' },
        }),
      );
    }

    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));

    const observed = await new DrizzleQuoteRuntimeState(db).getProviderQuota();
    expect(observed).toMatchObject({ limit: 1000, remaining: 777, window: 'rolling-30d' });
    expect(observed?.observedAt).toEqual(new Date('2026-03-16T14:00:00Z'));
  });

  it('BR-008-06: still zero provider calls outside the session', async () => {
    await seedAssets(5);
    const provider = acceptingProvider();
    const deps = depsAt('2026-03-14T14:00:00Z', provider);
    const calendar = new FakeTradingCalendar(windowTradingDays());
    await handleQuotesPoll({ ...deps, calendar });
    expect(provider.callCount).toBe(0);
  });

  it('BR-008-22: an asset outside the intraday set keeps its row untouched and is not polled', async () => {
    await seedAssets(63);
    const provider = acceptingProvider();
    await handleQuotesPoll(depsAt('2026-03-16T14:00:00Z', provider));
    const outside = assets[40];
    if (!outside) throw new Error('setup failed');
    expect(provider.calledTickers).not.toContain(outside.code);
    expect(await new DrizzleQuoteRepository(db).getLatestQuote(outside.id)).toBeNull();
  });

  describe('bcb.sync IBOV fetch (BR-008-21/27)', () => {
    function bcbDeps(provider: FakeQuoteProvider, instant: string) {
      const calendar = new FakeTradingCalendar(windowTradingDays());
      return {
        database: db,
        clock: new FakeClock(instant),
        calendar,
        indexSeriesRepository: new DrizzleIndexSeriesRepository(db),
        // No SGS data: the series loop is not what this is about.
        provider: {
          fetchSeries: async () => ok([]),
        },
        quoteProvider: provider,
      };
    }

    it('the IBOV request is counted against today', async () => {
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () => quoteOf('^BVSP'));
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:00:00Z'));
      expect(provider.callCount).toBe(1);
      expect((await usageOn('2026-03-16')).scheduled).toBe(1);
    });

    it('a refusal on the IBOV fetch is counted and sets the hold', async () => {
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () =>
        err(
          domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
            [QuotaContextKey.RETRY_AFTER_SECONDS]: 60,
          }),
        ),
      );
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:00:00Z'));
      expect((await usageOn('2026-03-16')).scheduled).toBe(1);
      // Next open after 21:00Z is the 17th at 13:00Z (60 s is shorter).
      expect(await new DrizzleQuoteRuntimeState(db).getHoldUntil()).toEqual(
        new Date('2026-03-17T13:00:00.000Z'),
      );
    });

    it('BR-008-21: retries and restarts in one day make at most one IBOV request', async () => {
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () => quoteOf('^BVSP'));
      // First run, a pg-boss retry, worker-start catch-up: each with fresh dependencies.
      for (const instant of [
        '2026-03-16T21:00:00Z',
        '2026-03-16T21:00:20Z',
        '2026-03-16T22:30:00Z',
      ]) {
        await handleBcbSync(bcbDeps(provider, instant));
      }
      expect(provider.callCount).toBe(1);
      expect((await usageOn('2026-03-16')).scheduled).toBe(1);

      // The next day it is fetched once more.
      await handleBcbSync(bcbDeps(provider, '2026-03-17T21:00:00Z'));
      expect(provider.callCount).toBe(2);
    });

    it('a failed IBOV attempt is not retried the same day, and is counted once', async () => {
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () => err(domainError(QuoteProviderErrorCode.UNAVAILABLE, {})));
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:00:00Z'));
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:10:00Z'));
      expect(provider.callCount).toBe(1);
      expect((await usageOn('2026-03-16')).scheduled).toBe(1);
    });

    it('BR-008-20: the IBOV request respects the day’s cap', async () => {
      const counter = new DrizzleQuoteBudgetCounter(db);
      for (let i = 0; i < DAILY_ALLOWANCE; i += 1) {
        await counter.increment(BusinessDate.of('2026-03-16'), 'scheduled');
      }
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () => quoteOf('^BVSP'));
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:00:00Z'));
      expect(provider.callCount).toBe(0);
    });

    it('under a hold the IBOV fetch is skipped and nothing is counted', async () => {
      await new DrizzleQuoteRuntimeState(db).setHoldUntil(
        new Date('2026-03-17T13:00:00Z'),
        'test hold',
      );
      const provider = new FakeQuoteProvider();
      provider.set('^BVSP', () => quoteOf('^BVSP'));
      await handleBcbSync(bcbDeps(provider, '2026-03-16T21:00:00Z'));
      expect(provider.callCount).toBe(0);
      expect((await usageOn('2026-03-16')).scheduled).toBe(0);
    });
  });
});

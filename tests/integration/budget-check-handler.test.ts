import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@/db/schema';
import { BusinessDate, FakeClock } from '@/core/shared/clock';
import { logger } from '@/lib/logger';
import { setRuntimeState } from '@/config/runtime-state';
import type { AssetId } from '@/core/shared/ids';
import { getEffectiveConfig } from '@/config/effective';
import { setConfigValue, invalidateDeploymentCache } from '@/config/resolve';
import { DrizzleAssetCatalogRepository } from '@/adapters/db/asset-catalog-repository';
import { DrizzleQuoteBudgetCounter } from '@/adapters/db/quote-budget-counter';
import { DrizzleQuoteRuntimeState } from '@/adapters/db/quote-runtime-state';
import {
  FakeHeldAssetsPort,
  FakePollingPriority,
  FakeTradingCalendar,
} from '@/core/quotes/test-support';
import { handleBudgetCheck } from '@/worker/handlers/budget';
import { applyMigrations, startTestDatabase, type TestDatabase } from '../support/postgres';
import { resetConfigState, resetQuoteRuntimeState } from '../support/reset';

/**
 * SPEC-008 BR-008-21/22/23 (#271) — `budget.check` over the rolling window,
 * end to end against real Postgres: it alerts on consumption and on an intraday
 * set smaller than the polling set, and it no longer degrades the cadence —
 * a `quotes.cadence_minutes` row the retired ladder left in `runtime_state`
 * is cleared, which `getEffectiveConfig` (SPEC-002's operator view) proves.
 */
describe('SPEC-008 budget.check handler — rolling window and intraday-set alert (integration)', () => {
  let database: TestDatabase;
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeAll(async () => {
    database = await startTestDatabase();
    await applyMigrations(database.migrationUrl);
    pool = new Pool({ connectionString: database.appUrl, max: 1 });
    db = drizzle(pool, { schema });
  }, 180_000);

  afterAll(async () => {
    await resetQuoteRuntimeState(database.migrationUrl);
    await pool.end();
    await database.stop();
  });

  beforeEach(async () => {
    await resetConfigState(database.migrationUrl);
    const migratorPool = new Pool({ connectionString: database.migrationUrl, max: 1 });
    try {
      await migratorPool.query(
        'TRUNCATE quote_budget_usage, quote_budget_daily, assets RESTART IDENTITY CASCADE',
      );
    } finally {
      await migratorPool.end();
    }
    invalidateDeploymentCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 2026-03-16 through 2026-04-14: 22 weekdays in the window. */
  function windowWeekdays(): string[] {
    const days: string[] = [];
    for (let offset = -29; offset < 30; offset += 1) {
      const date = new Date(Date.UTC(2026, 2, 16 + offset));
      const weekday = date.getUTCDay();
      if (weekday !== 0 && weekday !== 6) days.push(date.toISOString().slice(0, 10));
    }
    return days;
  }

  async function seedHeldAssets(count: number): Promise<AssetId[]> {
    const catalog = new DrizzleAssetCatalogRepository(db);
    const ids: AssetId[] = [];
    for (let i = 0; i < count; i += 1) {
      const asset = await catalog.upsertByCode({
        code: `STOCK${i}`,
        name: `Stock ${i}`,
        assetClass: 'stock',
      });
      ids.push(asset.id);
    }
    return ids;
  }

  async function run(held: AssetId[]): Promise<void> {
    await handleBudgetCheck({
      database: db,
      clock: new FakeClock('2026-03-16T14:00:00Z'),
      calendar: new FakeTradingCalendar(windowWeekdays()),
      catalog: new DrizzleAssetCatalogRepository(db),
      budgetCounter: new DrizzleQuoteBudgetCounter(db),
      heldAssets: new FakeHeldAssetsPort(held),
      priority: new FakePollingPriority(),
    });
  }

  const warnings = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((call) => String(call[1]));

  it('BR-008-22: alerts when the intraday set is smaller than the polling set', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await run(await seedHeldAssets(63));

    expect(warnings(warn).some((m) => m.includes('BR-008-22: the intraday set is smaller'))).toBe(
      true,
    );
    const call = warn.mock.calls.find((c) => String(c[1]).includes('BR-008-22'));
    // Hand-computed: 900 / 22 trading days = 40; (40 - 1) / 3 = 13 assets for a 63-asset polling set.
    expect(call?.[0]).toMatchObject({
      intradaySetSize: 13,
      pollingSetSize: 63,
      dailyAllowance: 40,
    });
  });

  it('BR-008-22: no alert when every held asset fits the intraday set', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await run(await seedHeldAssets(13));
    expect(warnings(warn).some((m) => m.includes('BR-008-22'))).toBe(false);
  });

  it('BR-008-21: alerts when the rolling window crosses the threshold, counting days inside it only', async () => {
    const counter = new DrizzleQuoteBudgetCounter(db);
    // 30-day window ending 2026-03-16 starts 2026-02-15; 2026-02-14 is outside it.
    for (let i = 0; i < 300; i += 1)
      await counter.increment(BusinessDate.of('2026-02-14'), 'scheduled');
    const warn = vi.spyOn(logger, 'warn');
    await run(await seedHeldAssets(5));
    expect(warnings(warn).some((m) => m.includes('BR-008-21'))).toBe(false);

    for (let i = 0; i < 700; i += 1)
      await counter.increment(BusinessDate.of('2026-03-10'), 'scheduled');
    await run(await seedHeldAssets(5));
    const call = warn.mock.calls.find((c) => String(c[1]).includes('BR-008-21'));
    expect(call?.[0]).toMatchObject({ requestQuota: 1000, windowDays: 30 });
    expect(call?.[0]).toMatchObject({ consumptionPct: 70 });
  });

  it('BR-008-22/21: each alert is raised once per São Paulo day, surviving a restart', async () => {
    const counter = new DrizzleQuoteBudgetCounter(db);
    for (let i = 0; i < 800; i += 1)
      await counter.increment(BusinessDate.of('2026-03-10'), 'scheduled');
    const held = await seedHeldAssets(63);
    const warn = vi.spyOn(logger, 'warn');

    await run(held);
    await run(held); // a later cycle the same day, fresh handler state
    const count = (needle: string) => warnings(warn).filter((m) => m.includes(needle)).length;
    expect(count('BR-008-21')).toBe(1);
    expect(count('BR-008-22')).toBe(1);

    // The next day both are raised again.
    await handleBudgetCheck({
      database: db,
      clock: new FakeClock('2026-03-17T14:00:00Z'),
      calendar: new FakeTradingCalendar(windowWeekdays()),
      catalog: new DrizzleAssetCatalogRepository(db),
      budgetCounter: new DrizzleQuoteBudgetCounter(db),
      heldAssets: new FakeHeldAssetsPort(held),
      priority: new FakePollingPriority(),
    });
    expect(count('BR-008-21')).toBe(2);
    expect(count('BR-008-22')).toBe(2);
  });

  it('BR-008-19/21: consumption is the larger of our count and the provider’s limit − remaining', async () => {
    // We counted nothing; brapi says 1000 - 100 = 900 of its window is spent.
    await new DrizzleQuoteRuntimeState(db).setProviderQuota({
      limit: 1000,
      remaining: 100,
      observedAt: new Date('2026-03-16T13:00:00Z'),
    });
    const warn = vi.spyOn(logger, 'warn');
    await run(await seedHeldAssets(5));
    const call = warn.mock.calls.find((c) => String(c[1]).includes('BR-008-21'));
    expect(call?.[0]).toMatchObject({ consumptionPct: 90, providerUsed: 900 });
  });

  it('#271: clears the cadence degradation the retired ladder wrote, and never writes one', async () => {
    // What the owner's instance carries: quotes.cadence_minutes = 60, source runtime.
    await setRuntimeState(db, 'quotes.cadence_minutes', 60, 'BR-008-22 (retired ladder)');
    invalidateDeploymentCache();
    let effective = await getEffectiveConfig(db);
    expect(effective.find((e) => e.key === 'quotes.cadence_minutes')?.source).toBe('runtime');

    await run(await seedHeldAssets(63));

    invalidateDeploymentCache();
    effective = await getEffectiveConfig(db);
    const cadence = effective.find((e) => e.key === 'quotes.cadence_minutes');
    expect(cadence?.source).toBe('default');
    expect(cadence?.value).toBe(30);
    const rows = await pool.query(
      `SELECT 1 FROM runtime_state WHERE key = 'quotes.cadence_minutes'`,
    );
    expect(rows.rowCount).toBe(0);
  });

  it('an operator-set cadence is left alone', async () => {
    await setConfigValue(db, {
      key: 'quotes.cadence_minutes',
      level: 'deployment',
      value: 45,
      actor: { kind: 'operator' },
    });
    invalidateDeploymentCache();
    await run(await seedHeldAssets(63));
    invalidateDeploymentCache();
    const cadence = (await getEffectiveConfig(db)).find((e) => e.key === 'quotes.cadence_minutes');
    expect(cadence?.value).toBe(45);
    expect(cadence?.source).toBe('deployment');
  });

  it('exposes the new quota keys with their defaults, and not the retired ones', async () => {
    const effective = await getEffectiveConfig(db);
    const valueOf = (key: string) => effective.find((e) => e.key === key)?.value;
    expect(valueOf('quotes.request_quota')).toBe(1000);
    expect(valueOf('quotes.quota_window_days')).toBe(30);
    expect(valueOf('quotes.intraday_polls_per_asset')).toBe(3);
    const keys = effective.map((e) => String(e.key));
    expect(keys).not.toContain('quotes.monthly_quota');
    expect(keys).not.toContain('quotes.degradation_ladder');
  });
});

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '@/db/schema';
import { BusinessDate } from '@/core/shared/clock';
import type { AssetId } from '@/core/shared/ids';
import { DrizzleStoredQuoteReader } from '@/adapters/db/opportunity-read-adapters';
import { applyMigrations, startTestDatabase, type TestDatabase } from '../support/postgres';
import { resetLedger } from '../support/reset';
import { seedAsset } from '../support/ledger-fixtures';

/**
 * SPEC-008 BR-008-24 / SPEC-018 BR-018-14 (#271) — the stored quote a rule is
 * evaluated against follows the price valuation shows: an asset outside the
 * intraday set, whose `latest_quotes` row is old while COTAHIST has a newer
 * close, is priced at that close as the `daily` tier. The previous trading day
 * is the floor "now": 2026-12-01, as for a read on Wednesday 2 December.
 */
describe('SPEC-018 DrizzleStoredQuoteReader — the close tier (integration)', () => {
  let database: TestDatabase;
  let pool: Pool;
  let reader: DrizzleStoredQuoteReader;
  let appPool: Pool;
  let stock: AssetId;
  let tesouro: AssetId;
  const floor = BusinessDate.of('2026-12-01');

  beforeAll(async () => {
    database = await startTestDatabase();
    await applyMigrations(database.migrationUrl);
    await resetLedger(database.migrationUrl);
    stock = (await seedAsset(database.migrationUrl, 'OUTS3', 'Outside set')).id;
    tesouro = (await seedAsset(database.migrationUrl, 'TD-2030', 'Tesouro 2030', 'tesouro_direto'))
      .id;
    pool = new Pool({ connectionString: database.migrationUrl, max: 2 });
    appPool = new Pool({ connectionString: database.appUrl, max: 2 });
    reader = new DrizzleStoredQuoteReader(drizzle(appPool, { schema }));
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await appPool?.end();
    await resetLedger(database.migrationUrl);
    await database.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE latest_quotes, price_quotes CASCADE');
  });

  const quote = (assetId: AssetId, price: string, at: string) =>
    pool.query(
      `INSERT INTO latest_quotes (asset_id, price, quoted_at, fetched_at, source) VALUES ($1, $2, $3, $3, 'brapi_free')`,
      [assetId, price, at],
    );
  const close = (assetId: AssetId, date: string, value: string) =>
    pool.query(
      `INSERT INTO price_quotes (asset_id, date, close, source) VALUES ($1, $2, $3, 'b3_cotahist')`,
      [assetId, date, value],
    );

  it('a close on a later day than the intraday quote is returned as the daily tier', async () => {
    await quote(stock, '5', '2026-11-27T17:00:00Z');
    await close(stock, '2026-12-01', '8');

    const got = (await reader.latestFor([stock], floor)).get(stock);

    expect(got?.tier).toBe('daily');
    expect(got?.price.toString()).toBe('8');
  });

  it('on the same day the official close supersedes the quote (BR-008-09)', async () => {
    await quote(stock, '5', '2026-12-01T17:00:00Z');
    await close(stock, '2026-12-01', '8');
    expect((await reader.latestFor([stock], floor)).get(stock)?.tier).toBe('daily');
  });

  it('a quote from a later day than the close stays the intraday tier', async () => {
    await quote(stock, '9', '2026-12-02T14:00:00Z');
    await close(stock, '2026-12-01', '8');

    const got = (await reader.latestFor([stock], floor)).get(stock);

    expect(got?.tier).toBe('intraday');
    expect(got?.price.toString()).toBe('9');
  });

  it('a listed asset with no intraday row is priced at a close no older than the floor', async () => {
    await close(stock, '2026-12-01', '8');
    const got = (await reader.latestFor([stock], floor)).get(stock);
    expect(got?.tier).toBe('daily');
    expect(got?.price.toString()).toBe('8');
  });

  it('AC-16: a listed asset with no intraday row and only an old close stays absent', async () => {
    await close(stock, '2026-11-20', '8');
    expect((await reader.latestFor([stock], floor)).has(stock)).toBe(false);
  });

  it('Tesouro Direto with no intraday row is priced at its latest close, the evaluator judging its age', async () => {
    await close(tesouro, '2026-11-20', '3000');
    const got = (await reader.latestFor([tesouro], floor)).get(tesouro);
    expect(got?.tier).toBe('daily');
    expect(got?.price.toString()).toBe('3000');
  });

  it('an asset with an intraday quote and no close at all keeps the quote', async () => {
    await quote(stock, '5', '2026-12-02T14:00:00Z');
    expect((await reader.latestFor([stock], floor)).get(stock)?.tier).toBe('intraday');
  });

  it('no assets means nothing read', async () => {
    expect((await reader.latestFor([], floor)).size).toBe(0);
  });
});

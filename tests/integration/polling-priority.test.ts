import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '@/db/schema';
import { UserId, type AssetId } from '@/core/shared/ids';
import type { Asset } from '@/core/quotes/ports';
import { rankPollingSet } from '@/core/quotes/polling-priority';
import { DrizzlePollingPriorityRepository } from '@/adapters/db/polling-priority-repository';
import { applyMigrations, startTestDatabase, type TestDatabase } from '../support/postgres';
import { resetLedger, resetUsers } from '../support/reset';
import { seedAsset } from '../support/ledger-fixtures';
import { seedUser } from '../support/users';

/**
 * SPEC-008 BR-008-22 (#271) — the intraday ranking's facts, gathered across
 * tenants against real Postgres: RLS-scoped `positions` and `opportunity_rules`
 * are read per tenant (AR-11), their values summed, and priced at the newer of
 * the intraday quote and the latest official close (BR-008-24).
 */
describe('SPEC-008 DrizzlePollingPriorityRepository (integration)', () => {
  let database: TestDatabase;
  let pool: Pool;
  let appPool: Pool;
  let repository: DrizzlePollingPriorityRepository;

  const alice = UserId.generate();
  const bob = UserId.generate();
  let big: Asset;
  let watched: Asset;
  let muted: Asset;
  let unpriced: Asset;
  let oldQuote: Asset;

  async function asset(code: string): Promise<Asset> {
    const seeded = await seedAsset(database.migrationUrl, code, code);
    return { id: seeded.id, code, name: code, assetClass: 'stock' };
  }

  beforeAll(async () => {
    database = await startTestDatabase();
    await applyMigrations(database.migrationUrl);
    await resetLedger(database.migrationUrl);
    await resetUsers(database.migrationUrl);
    await seedUser(database.migrationUrl, alice);
    await seedUser(database.migrationUrl, bob);
    pool = new Pool({ connectionString: database.migrationUrl, max: 2 });
    appPool = new Pool({ connectionString: database.appUrl, max: 2 });
    repository = new DrizzlePollingPriorityRepository(drizzle(appPool, { schema }));
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await appPool?.end();
    await resetLedger(database.migrationUrl);
    await resetUsers(database.migrationUrl);
    await database.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE opportunity_rules, positions, latest_quotes, price_quotes CASCADE');
    big = await asset('BIGG3');
    watched = await asset('WATC3');
    muted = await asset('MUTE3');
    unpriced = await asset('NOPR3');
    oldQuote = await asset('OLDQ3');
  });

  async function position(owner: UserId, assetId: AssetId, quantity: string) {
    await pool.query(
      `INSERT INTO positions
         (id, user_id, asset_id, institution_id, quantity, total_cost, average_cost, realized_gain)
       VALUES ($1, $2, $3, NULL, $4::numeric, $4::numeric * 10, CASE WHEN $4::numeric = 0 THEN 0 ELSE 10 END, 0)`,
      [randomUUID(), owner, assetId, quantity],
    );
  }

  async function quote(assetId: AssetId, price: string, quotedAt: string) {
    await pool.query(
      `INSERT INTO latest_quotes (asset_id, price, quoted_at, fetched_at, source)
       VALUES ($1, $2, $3, $3, 'test')`,
      [assetId, price, quotedAt],
    );
  }

  async function close(assetId: AssetId, date: string, value: string) {
    await pool.query(
      `INSERT INTO price_quotes (asset_id, date, close, source) VALUES ($1, $2, $3, 'b3_cotahist')`,
      [assetId, date, value],
    );
  }

  async function rule(
    owner: UserId,
    assetId: AssetId,
    flags: { active?: boolean; muted?: boolean },
  ) {
    await pool.query(
      `INSERT INTO opportunity_rules
         (id, user_id, asset_id, lower_bound, lower_state, default_state, active, muted)
       VALUES ($1, $2, $3, 1, 'buy', 'hold', $4, $5)`,
      [randomUUID(), owner, assetId, flags.active ?? true, flags.muted ?? false],
    );
  }

  it('sums a position across tenants, and falls back to the quote when no close exists', async () => {
    await position(alice, big.id, '100');
    await position(bob, big.id, '50');
    await quote(big.id, '20.5', '2026-12-02T14:00:00Z');

    const [row] = await repository.describe([big]);

    // Hand-computed: (100 + 50) × 20.5 = 3075.
    expect(row?.marketValue?.toString()).toBe('3075');
    expect(row?.watched).toBe(false);
  });

  it('an active, unmuted rule in any tenant marks the asset watched; a muted or inactive one does not', async () => {
    await position(alice, watched.id, '1');
    await position(alice, muted.id, '1');
    await rule(bob, watched.id, {}); // another tenant watches it
    await rule(alice, muted.id, { muted: true });
    await rule(bob, muted.id, { active: false });

    const rows = await repository.describe([watched, muted]);

    expect(rows.find((r) => r.code === 'WATC3')?.watched).toBe(true);
    expect(rows.find((r) => r.code === 'MUTE3')?.watched).toBe(false);
  });

  it('BR-008-22: the last official close prices the position, not an older quote', async () => {
    await position(alice, oldQuote.id, '10');
    await quote(oldQuote.id, '5', '2026-11-27T17:00:00Z');
    await close(oldQuote.id, '2026-12-01', '8');

    const [row] = await repository.describe([oldQuote]);

    expect(row?.marketValue?.toString()).toBe('80'); // 10 × 8, not 10 × 5
  });

  it('BR-008-22: a fresher intraday quote does not move the ranking value — the close does not churn mid-day', async () => {
    await position(alice, oldQuote.id, '10');
    await quote(oldQuote.id, '9', '2026-12-02T14:00:00Z');
    await close(oldQuote.id, '2026-12-01', '8');

    const [row] = await repository.describe([oldQuote]);

    expect(row?.marketValue?.toString()).toBe('80'); // 10 × the close, not 10 × 9
  });

  it('an asset with a close and no quote is valued at the close; one with neither has no value', async () => {
    await position(alice, big.id, '2');
    await close(big.id, '2026-12-01', '7.25');
    await position(alice, unpriced.id, '3');

    const rows = await repository.describe([big, unpriced]);

    expect(rows.find((r) => r.code === 'BIGG3')?.marketValue?.toString()).toBe('14.5');
    expect(rows.find((r) => r.code === 'NOPR3')?.marketValue).toBeNull();
  });

  it('ranks watched first, then value, then an unpriced asset last — through the pure ordering', async () => {
    await position(alice, big.id, '1000');
    await quote(big.id, '100', '2026-12-02T14:00:00Z'); // 100000
    await position(alice, watched.id, '1');
    await quote(watched.id, '1', '2026-12-02T14:00:00Z'); // 1
    await rule(alice, watched.id, {});
    await position(alice, oldQuote.id, '10');
    await quote(oldQuote.id, '5', '2026-12-02T14:00:00Z'); // 50
    await position(alice, unpriced.id, '3');
    const all = [unpriced, oldQuote, big, watched];

    const ranked = rankPollingSet(await repository.describe(all));

    expect(ranked.map((id) => all.find((a) => a.id === id)?.code)).toEqual([
      'WATC3',
      'BIGG3',
      'OLDQ3',
      'NOPR3',
    ]);
  });

  it('a closed (zero) position contributes nothing, and no assets means no rows', async () => {
    await position(alice, big.id, '0');
    await quote(big.id, '10', '2026-12-02T14:00:00Z');
    const [row] = await repository.describe([big]);
    expect(row?.marketValue).toBeNull();
    expect(await repository.describe([])).toEqual([]);
  });
});

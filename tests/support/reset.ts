import { Pool } from 'pg';
import { assertNotPersonalDatabase } from '@/db/personal-guard';

/**
 * TS-03: every test is independent and order-agnostic.
 *
 * That property came for free while each suite file started its own
 * Testcontainer, and vanished the moment the suites ran against one reused
 * database — a CI service container. The failure it produced was worth reading
 * carefully: a `runtime_state` row written by one file made a *different*
 * file's deployment-level write appear not to take effect, because runtime
 * state legitimately outranks operator config (BR-002-05). Nothing was wrong
 * with either test or with the code; they were simply sharing a database and
 * assuming they were not.
 *
 * Truncating rather than dropping keeps the schema — and therefore the RLS
 * policies — exactly as the migrations left them, which is the thing the
 * isolation suite is there to exercise.
 */
const CONFIG_TABLES = ['config_overrides', 'runtime_state', 'audit_log'] as const;

/**
 * SPEC-008 (#271): the quote path's autonomous state — the refusal hold, the
 * provider's last quota report and the once-a-day markers — lives in
 * `runtime_state` beside rows other suites read. A suite that runs the poll or
 * `bcb.sync` handlers clears these in `beforeEach` and `afterAll`: left behind
 * on a shared database, a hold or a "IBOV already requested today" marker makes
 * the next file's provider silently never called.
 */
export async function resetQuoteRuntimeState(migrationUrl: string): Promise<void> {
  await truncate(
    migrationUrl,
    `DELETE FROM runtime_state WHERE key IN ('quotes.refusal_hold', 'quotes.provider_quota') OR key LIKE 'quotes.marker.%'`,
  );
}

export async function resetConfigState(migrationUrl: string): Promise<void> {
  await truncate(migrationUrl, `TRUNCATE ${CONFIG_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

/**
 * Tenant roots seeded by other suites. Cascades into every tenant-scoped table,
 * which is exactly what AR-27 promises and a convenient way to prove it still
 * holds.
 */
export async function resetUsers(migrationUrl: string): Promise<void> {
  await truncate(migrationUrl, 'TRUNCATE users RESTART IDENTITY CASCADE');
}

/**
 * SPEC-006/SPEC-007 reference data.
 *
 * `assets` and `institutions` are **shared** tables (AR-15), so they carry no
 * `user_id` and `resetUsers`'s cascade does not reach them — a suite that
 * seeded `PETR4` would leave it behind for the next file, whose own insert
 * then trips the `assets_code_unique` constraint. `transactions` and
 * `positions` *are* cascaded by `resetUsers`, but they are truncated here too
 * so a file can reset the ledger without disturbing another suite's tenants.
 *
 * TRUNCATE runs as the migrator, which owns the tables — and `FORCE ROW LEVEL
 * SECURITY` does not apply to TRUNCATE, so no tenant context is needed.
 */
const LEDGER_TABLES = [
  'positions',
  'transactions',
  'import_rows',
  'fixed_income_contracts',
  'import_batches',
  'assets',
  'institutions',
] as const;

export async function resetLedger(migrationUrl: string): Promise<void> {
  await truncate(migrationUrl, `TRUNCATE ${LEDGER_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

/**
 * SPEC-010's three tables, plus SPEC-014's allocation event log.
 * `wallet_allocations` and `wallet_asset_rules` cascade from `wallets` (and
 * from `users` via `resetUsers`), but truncating them explicitly lets a suite
 * reset wallets alone without disturbing another file's ledger fixtures on the
 * shared CI database (TS-03).
 *
 * `wallet_allocation_events` is listed **because it does not cascade from
 * `wallets`** — deleting a wallet must not erase the record that it once held
 * something (SPEC-014 BR-014-12). That is correct for production and makes it
 * the one table here that a `wallets` truncation would leave behind, which on
 * the shared database is a later file's wallet income appearing from nowhere.
 */
const WALLET_TABLES = [
  'wallet_allocation_events',
  'wallet_allocations',
  'wallet_asset_rules',
  // SPEC-017. Ordered before `wallets` like every other child table — the
  // CASCADE would take it anyway, but naming it keeps the list a readable
  // inventory of what a wallet reset actually clears.
  'wallet_targets',
  // SPEC-019. Cascades from `wallets` (unlike `wallet_allocation_events`
  // above) — see `wallet_goals`'s own comment in `src/db/schema/goals.ts` for
  // why a goal is allowed to disappear with the wallet it was about.
  'wallet_goals',
  'wallets',
] as const;

export async function resetWallets(migrationUrl: string): Promise<void> {
  await truncate(migrationUrl, `TRUNCATE ${WALLET_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

/**
 * SPEC-004's `consents`. Cascades from `resetUsers` already (AR-27), but
 * truncated explicitly for the same reason `resetWallets` is: a suite that
 * only cares about consent state can reset it without disturbing another
 * file's seeded tenants on the shared CI database (TS-03/TS-33/TS-34).
 */
export async function resetConsents(migrationUrl: string): Promise<void> {
  await truncate(migrationUrl, 'TRUNCATE consents RESTART IDENTITY CASCADE');
}

/**
 * SPEC-018's two tables. `opportunity_notifications` cascades from
 * `opportunity_rules` (which itself cascades from `users`), so `resetUsers`
 * alone would clear both — but truncating them explicitly, like every other
 * `reset*` helper here, lets a suite reset opportunity state without
 * disturbing another file's seeded tenants on the shared CI database
 * (TS-03). Listed child-first for the same readability reason as
 * `WALLET_TABLES`, even though the CASCADE would take it regardless.
 */
const OPPORTUNITY_TABLES = ['opportunity_notifications', 'opportunity_rules'] as const;

export async function resetOpportunity(migrationUrl: string): Promise<void> {
  await truncate(
    migrationUrl,
    `TRUNCATE ${OPPORTUNITY_TABLES.join(', ')} RESTART IDENTITY CASCADE`,
  );
}

/**
 * SPEC-021 BR-021-08 (AR-72): every helper below truncates through this, so no
 * individual reset can skip the marker check — a test that calls one directly
 * with a hand-built URL still passes through the guard before `TRUNCATE`.
 */
async function truncate(migrationUrl: string, statement: string): Promise<void> {
  await assertNotPersonalDatabase(migrationUrl);
  const pool = new Pool({ connectionString: migrationUrl, max: 1 });
  try {
    await pool.query(statement);
  } finally {
    await pool.end();
  }
}

import { db as globalDb, type Database } from '@/db/client';
import { env } from '@/lib/env';
import { SystemClock } from '@/core/shared/clock';
import { resolveConfig } from '@/config/resolve';
import { DrizzleAssetCatalogRepository } from '@/adapters/db/asset-catalog-repository';
import { DrizzleQuoteRepository } from '@/adapters/db/quote-repository';
import { DrizzleIndexSeriesRepository } from '@/adapters/db/index-series-repository';
import { DrizzleQuoteBudgetCounter } from '@/adapters/db/quote-budget-counter';
import { DrizzleQuoteRuntimeState } from '@/adapters/db/quote-runtime-state';
import { DrizzlePollingPriorityRepository } from '@/adapters/db/polling-priority-repository';
import { B3TradingCalendar } from '@/adapters/calendar/b3-calendar';
import { BrapiQuoteProvider } from '@/adapters/quotes/brapi';
import { BcbSgsIndexSeriesProvider } from '@/adapters/quotes/bcb-sgs';
import { TesouroTransparenteProvider } from '@/adapters/quotes/tesouro';
import { B3CotahistCloseSource } from '@/adapters/quotes/cotahist';

/**
 * AR-04: worker handlers are thin entrypoints — this is the composition
 * root that wires `core/quotes/`'s ports to their concrete adapters for the
 * scheduled jobs in this directory. Quote-polling jobs run with **no tenant
 * context** (SPEC-003 BR-003-07 — the only cross-tenant work permitted,
 * since every table touched here is a shared reference table), so this
 * reads a `Database` directly rather than through `withTenant`.
 *
 * Every function here takes an optional `database` parameter, defaulting to
 * the process-wide singleton (`@/db/client`) — this is what lets an
 * integration test point config resolution at its own Testcontainers
 * instance instead of the real `DATABASE_URL`. Without it, `resolveConfig`
 * calls buried inside a handler would silently reconnect to whatever
 * `env().DATABASE_URL` happens to be (a placeholder in the test environment)
 * even when every port passed to the handler was correctly overridden.
 */
export function buildQuotesComposition(database: Database = globalDb) {
  const clock = new SystemClock();
  const calendar = new B3TradingCalendar();
  const catalog = new DrizzleAssetCatalogRepository(database);
  const repository = new DrizzleQuoteRepository(database);
  const indexSeriesRepository = new DrizzleIndexSeriesRepository(database);
  const budgetCounter = new DrizzleQuoteBudgetCounter(database);
  const runtimeState = new DrizzleQuoteRuntimeState(database);
  const priority = new DrizzlePollingPriorityRepository(database);
  return {
    clock,
    calendar,
    catalog,
    repository,
    indexSeriesRepository,
    budgetCounter,
    runtimeState,
    priority,
  };
}

/**
 * BR-008-26: the provider is resolved from config, never hardcoded — swapping
 * vendor/tier is a config change. The token is a secret, so it comes from the
 * environment (AR-43), never from the registry (#151).
 */
export async function buildQuoteProvider(
  database: Database = globalDb,
): Promise<BrapiQuoteProvider> {
  const provider = await resolveConfig('quotes.provider', { db: database });
  const apiToken = env().BRAPI_TOKEN;
  return new BrapiQuoteProvider({ source: provider.value, ...(apiToken ? { apiToken } : {}) });
}

/** The endpoint is an environment override (#123), unset in every real instance. */
export function buildIndexSeriesProvider(): BcbSgsIndexSeriesProvider {
  const baseUrl = env().BCB_SGS_BASE_URL;
  return new BcbSgsIndexSeriesProvider({ source: 'bcb_sgs', ...(baseUrl ? { baseUrl } : {}) });
}

export function buildTesouroProvider(): TesouroTransparenteProvider {
  const url = env().TESOURO_PRICES_URL;
  return new TesouroTransparenteProvider({
    source: 'tesouro_transparente',
    ...(url ? { url } : {}),
  });
}

/**
 * SPEC-008 BR-008-30, DL-008-14 (#171) — official closes come from B3's
 * COTAHIST, never from the quote provider. The endpoint is an environment
 * override, unset in every real instance.
 */
export async function buildOfficialCloseSource(
  database: Database = globalDb,
): Promise<B3CotahistCloseSource> {
  const timeout = await resolveConfig('quotes.cotahist_timeout_ms', { db: database });
  const baseUrl = env().B3_COTAHIST_BASE_URL;
  return new B3CotahistCloseSource({
    source: OFFICIAL_CLOSE_SOURCE,
    timeoutMs: timeout.value,
    ...(baseUrl ? { baseUrl } : {}),
  });
}

/** `price_quotes.source` of every close read from COTAHIST. */
export const OFFICIAL_CLOSE_SOURCE = 'b3_cotahist';

export interface QuoteBudgetConfig {
  readonly cadenceMinutes: number;
  readonly requestQuota: number;
  readonly quotaWindowDays: number;
  readonly intradayPollsPerAsset: number;
  readonly ondemandReservePct: number;
  readonly budgetAlertPct: number;
}

/** Deployment-level resolution — no `userId`. */
export async function resolveQuoteBudgetConfig(
  database: Database = globalDb,
): Promise<QuoteBudgetConfig> {
  const [cadence, quota, windowDays, polls, reservePct, alertPct] = await Promise.all([
    resolveConfig('quotes.cadence_minutes', { db: database }),
    resolveConfig('quotes.request_quota', { db: database }),
    resolveConfig('quotes.quota_window_days', { db: database }),
    resolveConfig('quotes.intraday_polls_per_asset', { db: database }),
    resolveConfig('quotes.ondemand_reserve_pct', { db: database }),
    resolveConfig('quotes.budget_alert_pct', { db: database }),
  ]);
  return {
    cadenceMinutes: cadence.value,
    requestQuota: quota.value,
    quotaWindowDays: windowDays.value,
    intradayPollsPerAsset: polls.value,
    ondemandReservePct: reservePct.value,
    budgetAlertPct: alertPct.value,
  };
}

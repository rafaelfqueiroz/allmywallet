import type { BusinessDate } from '@/core/shared/clock';
import type { Money, Quantity } from '@/core/shared/money';
import type { AssetId, UserId } from '@/core/shared/ids';
import type { DomainError } from '@/core/shared/domain-error';
import type { Result } from '@/core/shared/result';

export type { Clock } from '@/core/shared/clock';

/**
 * SPEC-008 — domain types and ports. AR-02/AR-03: declared here, next to the
 * use cases in this directory that need them; `src/adapters/quotes/` and
 * `src/adapters/calendar/` implement them, `src/db/schema/market.ts` is the
 * storage shape they are read from and written to.
 */

/**
 * The eight classes the catalog holds — the same set SPEC-006 constrains
 * `assets.class` to, declared here rather than imported because `core/` may
 * not reach into `src/db/` (AR-01).
 *
 * BR-008-11: fixed income (CDB/LCI/LCA) has no intraday behaviour and is
 * priced by SPEC-009's accrual rather than by a quote provider. That is a
 * statement about which assets get *polled*, not about which rows exist —
 * the ledger records CDB purchases, so those rows are in this catalog. The
 * narrowing lives in `derivePollingSet`'s class filter, which is where it can
 * be tested; a narrower type here would only have forced a lie in the
 * repository's row mapping.
 */
export type AssetClass = 'stock' | 'fii' | 'bdr' | 'etf' | 'tesouro_direto' | 'cdb' | 'lci' | 'lca';

export interface Asset {
  readonly id: AssetId;
  /**
   * The catalog's identifying code — `PETR4`, `HGLG11`, `Tesouro IPCA+ 2029`.
   * Named `code` rather than `ticker` because the catalog also holds
   * instruments that have no ticker; `ticker` survives below on the
   * provider-facing ports, where it genuinely is one.
   */
  readonly code: string;
  readonly name: string;
  readonly assetClass: AssetClass;
}

/**
 * BR-008-16: an unknown ticker is validated against the catalog **before**
 * any provider call, so a typo cannot spend budget. AR-02/AR-03: a real seam
 * — the Drizzle-backed adapter in production, a hand-written fake (TS-02) in
 * every use-case test.
 */
export interface AssetCatalogPort {
  findByCode(code: string): Promise<Asset | null>;
  findById(id: AssetId): Promise<Asset | null>;
  findByIds(ids: readonly AssetId[]): Promise<readonly Asset[]>;
  /**
   * BR-008-12: Tesouro Transparente's daily CSV is the catalog for Tesouro
   * Direto titles — there is no separate curation step, so `tesouro.sync`
   * onboards a title into `assets` the first time it sees it and refreshes
   * its name thereafter. Idempotent on `code` (AR-19).
   */
  upsertByCode(input: { code: string; name: string; assetClass: AssetClass }): Promise<Asset>;
}

/**
 * BR-008-08/BR-008-25: the polling set is derived, not configured — exactly
 * the distinct assets held in at least one user's non-zero position, across
 * all tenants (quotes are shared, BR-008-25). This port is the seam between
 * "quotes" and wherever positions eventually live (SPEC-006/007); see the
 * dispatch report for why no concrete adapter ships with this task.
 */
export interface HeldAssetsPort {
  listDistinctHeldAssetIds(): Promise<readonly AssetId[]>;
}

export interface LatestQuote {
  readonly assetId: AssetId;
  readonly price: Money;
  /** When the provider says this price is as-of (BR-008-01: ~30 min behind `fetchedAt`). */
  readonly quotedAt: Date;
  /** When this system actually made the request. Distinct from `quotedAt` — BR-008-04 shows both. */
  readonly fetchedAt: Date;
  readonly source: string;
}

export interface PriceQuote {
  readonly assetId: AssetId;
  readonly date: BusinessDate;
  readonly close: Money;
  readonly source: string;
}

/**
 * BR-008-10: intraday quotes update *current* value only and never rewrite a
 * historical data point — the two methods below are what make that
 * enforceable: `upsertLatestQuote` touches only the single-row-per-asset
 * `latest_quotes` table, `upsertClosePrice` touches only `price_quotes`,
 * keyed by `(assetId, date)`, and nothing in this port lets one path reach
 * the other's storage.
 */
export interface QuoteRepositoryPort {
  getLatestQuote(assetId: AssetId): Promise<LatestQuote | null>;
  upsertLatestQuote(quote: LatestQuote): Promise<void>;
  getClosePrice(assetId: AssetId, date: BusinessDate): Promise<PriceQuote | null>;
  /** BR-008-09: the official close supersedes the day's last intraday quote in history. */
  upsertClosePrice(quote: PriceQuote): Promise<void>;
}

/**
 * #161 — the Tesouro sync's write. Tesouro Transparente republishes every
 * title's whole history daily, so the sync offers all of it and this stores
 * only the `(asset, date)` closes not already held: a day any earlier run
 * missed is filled by the next one, and a day already stored is left exactly
 * as it is (the file publishes one morning price per day). A close that now
 * exists is not a gap (SPEC-021 BR-021-31), so a gap row it covers is cleared.
 *
 * AR-19: inserting what is missing is idempotent — a retried or repeated run
 * inserts nothing.
 */
export interface CloseHistoryWriterPort {
  insertMissingCloses(quotes: readonly PriceQuote[]): Promise<InsertedCloses>;
}

export interface InsertedCloses {
  readonly inserted: number;
  /**
   * The earliest date a close was inserted for, or `null` when nothing was
   * missing — every snapshot from there on read a carried-forward or cost
   * figure, and needs rebuilding (SPEC-021 BR-021-30).
   */
  readonly earliest: BusinessDate | null;
}

export type IndexSeriesCode = 'CDI' | 'IPCA' | 'SELIC' | 'IBOV';

export interface IndexSeriesPointRecord {
  readonly code: IndexSeriesCode;
  readonly date: BusinessDate;
  readonly value: Quantity;
  readonly source: string;
}

export interface IndexSeriesRepositoryPort {
  latestDate(code: IndexSeriesCode): Promise<BusinessDate | null>;
  upsertPoints(points: readonly IndexSeriesPointRecord[]): Promise<void>;
}

/**
 * BR-008-19/BR-008-20/BR-008-21: a provider-wide request counter, **per
 * calendar day** (`quote_budget_daily`), partitioned into 'scheduled' and
 * 'ondemand' — the partition is what makes the reserve
 * (`quotes.ondemand_reserve_pct`) a real budget wall rather than a shared
 * pool a burst of searching could drain. The provider's quota is a *rolling*
 * window (BR-008-19), which a per-month key cannot express; a per-day key
 * sums over any window. Keyed by the deployment's own business date.
 */
export type BudgetKind = 'scheduled' | 'ondemand';

export interface BudgetUsage {
  readonly scheduled: number;
  readonly ondemand: number;
}

export interface BudgetCounterPort {
  /** Sum over the inclusive range `[from, to]` — the rolling window (BR-008-19/21). */
  usageBetween(from: BusinessDate, to: BusinessDate): Promise<BudgetUsage>;
  /**
   * BR-008-21: called once per request **sent**, accepted or refused — the
   * provider counts a refused call against the window too. AR-19: one atomic
   * increment in the database.
   */
  increment(date: BusinessDate, kind: BudgetKind): Promise<void>;
}

/**
 * BR-008-19: the provider's own report of its quota, read off the headers of
 * every response (`x-ratelimit-*`). A count, not money — a plain number is
 * correct (AR-06). Each field is `undefined` when the header was absent or
 * unreadable, never NaN.
 */
export interface ProviderQuotaReport {
  readonly limit?: number;
  readonly remaining?: number;
  readonly window?: string;
}

/**
 * BR-008-19/27 + BR-008-23: what the quote path remembers across a restart
 * that is not operator configuration — the provider's last reported quota and
 * the hold a refusal (HTTP 429) set. Runtime state (SPEC-002 BR-002-05/06),
 * never `config_overrides`.
 */
export interface ProviderQuotaObservation extends ProviderQuotaReport {
  readonly observedAt: Date;
}

export interface QuoteRuntimeStatePort {
  /** BR-008-27: until when every quote request is held, or `null` when none is. */
  getHoldUntil(): Promise<Date | null>;
  setHoldUntil(until: Date, reason: string): Promise<void>;
  clearHold(): Promise<void>;
  getProviderQuota(): Promise<ProviderQuotaObservation | null>;
  setProviderQuota(observation: ProviderQuotaObservation): Promise<void>;
  /** BR-008-19: drops the remembered report — used when a hold ends, so a stale `remaining: 0` cannot outlive the refusal it came from. */
  clearProviderQuota(): Promise<void>;
  /**
   * BR-008-21/22 (#271): small named facts that must survive a restart — the
   * São Paulo date of the last IBOV attempt (`index_attempt`) and of the last
   * alert of each kind, so each is raised once a day instead of every cycle.
   */
  getMarker(name: QuoteMarker): Promise<string | null>;
  setMarker(name: QuoteMarker, value: string): Promise<void>;
}

export type QuoteMarker = 'index_attempt' | 'alert_threshold' | 'alert_shortfall';

/** One held asset, as the intraday ranking sees it (BR-008-22). */
export interface PollingPriorityInput {
  readonly assetId: AssetId;
  readonly code: string;
  /** An active, unmuted watch rule (SPEC-018) exists for it, in any tenant. */
  readonly watched: boolean;
  /** Position market value summed across every tenant; `null` when nothing prices the asset. */
  readonly marketValue: Money | null;
}

/** BR-008-22: the facts the intraday ranking needs, gathered across tenants. */
export interface PollingPriorityPort {
  describe(assets: readonly Asset[]): Promise<readonly PollingPriorityInput[]>;
}

/** BR-008-17: on-demand lookups are rate-limited per user. */
export interface QuoteRateLimiter {
  tryConsume(userId: UserId): boolean;
}

export interface TradingSession {
  readonly date: BusinessDate;
  readonly openUtc: Date;
  readonly closeUtc: Date;
  readonly isHalfSession: boolean;
}

/**
 * BR-008-07: the calendar, including half-sessions, is data driven by
 * configuration (`market.trading_calendar` selects the dataset), never
 * hardcoded hours scattered through polling logic.
 */
export interface TradingCalendar {
  isTradingDay(date: BusinessDate): boolean;
  sessionFor(date: BusinessDate): TradingSession | undefined;
  /** BR-008-05/06: whether the regular B3 session is open at this exact instant. */
  isSessionOpen(instant: Date): boolean;
  /** The regular (non-half) session length in minutes — cadence/budget arithmetic's input. */
  regularSessionMinutes(): number;
  /** Number of trading days in the given `YYYY-MM` month. */
  tradingDaysInMonth(yearMonth: string): number;
}

export interface QuoteProviderResult {
  readonly ticker: string;
  readonly price: Money;
  readonly quotedAt: Date;
  /** Names the active `quotes.provider` adapter — persisted so BR-008-04's delay-tier display can name it. */
  readonly source: string;
  /** BR-008-19: the provider's own quota report on this response, when it sent one. */
  readonly quota?: ProviderQuotaReport;
}

export const QuoteProviderErrorCode = {
  /** BR-008-18: the provider does not have this ticker — not a transient fault. */
  NOT_FOUND: 'QUOTE_PROVIDER_NOT_FOUND',
  /** BR-008-27: a transient failure — retried with backoff by the caller, not looped here. */
  UNAVAILABLE: 'QUOTE_PROVIDER_UNAVAILABLE',
  /**
   * BR-008-27: HTTP 429 — the plan's quota refused the request. Not a fault to
   * retry: it holds every quote request until `retryAfterSeconds` has passed.
   * The error details carry `retryAfterSeconds` and `quota` when sent.
   */
  QUOTA_REFUSED: 'QUOTE_PROVIDER_QUOTA_REFUSED',
} as const;
export type QuoteProviderErrorCode =
  (typeof QuoteProviderErrorCode)[keyof typeof QuoteProviderErrorCode];

/**
 * AR-02/AR-03/DV-11: named for the role, not `BrapiClient` — BR-008-26
 * requires swapping vendor or delay tier to never touch valuation logic, and
 * this is the seam that makes that true.
 *
 * SPEC-008 BR-008-09/BR-008-30, DL-008-14 (#171) — this port no longer
 * carries a historical-closes method. Every official close, including one
 * older than this provider's own history window, is read from
 * `OfficialCloseSource` (B3's COTAHIST) instead; an intraday-quote provider
 * is never the source of a value written to `price_quotes`.
 */
export interface QuoteProvider {
  fetchQuote(ticker: string): Promise<Result<QuoteProviderResult, DomainError>>;
}

/**
 * SPEC-021 BR-021-28 — "since the last recorded close capture", **per asset**
 * (#169). Each asset's newest `price_quotes` date is its own last capture; this
 * returns the oldest of those, so the catch-up window reaches back to the
 * asset that has been missing longest. `null` when none of `assetIds` has ever
 * had a close captured; an asset with no close at all is left out, since it
 * has no absence to measure.
 *
 * It was the newest date across all of them, and that let one captured asset
 * hide every other asset's missed days: with brapi refusing all but three test
 * tickers (#151), PETR4's daily close made catch-up report "no close was
 * missed" while 60 assets went eight trading days without one. Assets already
 * captured cost nothing in the wider window — `syncOfficialCloses`'s window
 * pairs (`core/quotes/sync-official-closes.ts`) skip any `(asset, date)` that
 * already has a close from `source.source`.
 *
 * Kept off `QuoteRepositoryPort` so the ports every existing quote job depends
 * on do not grow a method only catch-up needs.
 */
export interface LatestCloseDatePort {
  oldestLastCloseAmong(assetIds: readonly AssetId[]): Promise<BusinessDate | null>;
}

/**
 * SPEC-021 BR-021-31 — why a close could not be recovered. Persisted as a
 * code, never prose (AR-44), so the chart can say *that* a day is a gap and
 * an operator can say *why*.
 */
export const CloseGapReason = {
  /** The provider request failed outright — network, 5xx, unparseable. */
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  /** The request succeeded but the provider's history has no close for the day. */
  NOT_SUPPLIED: 'not_supplied',
  /**
   * BR-021-32: the scheduled share of the monthly budget could not afford the
   * request. Kept as a code (existing rows still carry it, and the database
   * CHECK constraint still admits it) but nothing writes it any more since
   * #171: COTAHIST is not the brapi quota BR-021-32 governs, so
   * `syncOfficialCloses` never checks or charges one.
   */
  BUDGET_EXHAUSTED: 'budget_exhausted',
} as const;
export type CloseGapReason = (typeof CloseGapReason)[keyof typeof CloseGapReason];

export interface CloseGap {
  readonly assetId: AssetId;
  readonly date: BusinessDate;
  readonly reason: CloseGapReason;
}

/**
 * SPEC-021 BR-021-31 — a gap is **recorded**, not inferred from an absent
 * row. An absent `price_quotes` row cannot distinguish "never tried" from
 * "tried and the provider had nothing", and only the second is a gap.
 */
export interface CloseGapRepositoryPort {
  /** AR-19: keyed `(assetId, date)` — recording the same gap twice overwrites. */
  recordGap(gap: CloseGap): Promise<void>;
  /** A close recovered on a later attempt supersedes the gap it filled. */
  clearGap(assetId: AssetId, date: BusinessDate): Promise<void>;
}

/**
 * SPEC-008 BR-008-09/BR-008-30, DL-008-14 (#171) — one official close as B3's
 * COTAHIST states it: `PREULT` of the spot-market (`TPMERC` 010) row for
 * `CODNEG`, divided by `FATCOT` so it is always a per-unit price.
 */
export interface OfficialClose {
  /** `CODNEG`, trimmed — the catalog's `code` for a listed asset (`PETR4`). */
  readonly ticker: string;
  readonly date: BusinessDate;
  readonly close: Money;
}

export interface OfficialClosesFile {
  /** Rows for the requested tickers only, in no particular order. */
  readonly closes: readonly OfficialClose[];
  /**
   * The latest `DATPRE` among **all** quote rows of the file, not only the
   * requested ones — `null` for a file with no quote rows. A requested date
   * after it is not yet published; a requested date on or before it with no
   * row for a ticker is a day that ticker has no close for.
   */
  readonly lastDate: BusinessDate | null;
}

export const OfficialCloseSourceErrorCode = {
  /** The file does not exist yet (HTTP 404) — retried later, never a gap (BR-008-09). */
  NOT_PUBLISHED: 'OFFICIAL_CLOSES_NOT_PUBLISHED',
  /** Network failure, a non-404 error status, a timeout, or a file that does not parse. */
  UNAVAILABLE: 'OFFICIAL_CLOSES_UNAVAILABLE',
} as const;
export type OfficialCloseSourceErrorCode =
  (typeof OfficialCloseSourceErrorCode)[keyof typeof OfficialCloseSourceErrorCode];

/**
 * SPEC-008 BR-008-30 — B3's public historical-quotes files, fetched without
 * credentials (SPEC-003 BR-003-08). The daily file (`COTAHIST_DddMMyyyy.ZIP`)
 * serves recent days; the annual file (`COTAHIST_Aaaaa.ZIP`) serves many days
 * of one year in a single request. Named for the role, not the vendor (DV-11).
 *
 * BR-008-31: what comes back values and charts the user's own portfolio only.
 */
export interface OfficialCloseSource {
  /** Persisted as `price_quotes.source` for every close this source supplies. */
  readonly source: string;
  fetchDay(
    date: BusinessDate,
    tickers: ReadonlySet<string>,
  ): Promise<Result<OfficialClosesFile, DomainError>>;
  fetchYear(
    year: number,
    tickers: ReadonlySet<string>,
  ): Promise<Result<OfficialClosesFile, DomainError>>;
}

/**
 * SPEC-008 BR-008-09/BR-008-30 (#171) — one stored listed-asset close that is
 * *not* from B3's COTAHIST: a leftover intraday-provider write from before this
 * spec, or one written by a still-misconfigured source. `syncOfficialCloses`
 * (`core/quotes/sync-official-closes.ts`) uses this to supersede every such
 * close with COTAHIST's own, regardless of the run's own window and
 * regardless of whether the asset is currently held — a close in history
 * must never disagree with B3 about a day it does cover.
 */
export interface UnofficialClosesPort {
  /**
   * Every `price_quotes` row for a listed asset (stock/fii/bdr/etf) whose
   * `source` is not `officialSource`, any date, any asset. `code` is the
   * catalog code (`OfficialClose.ticker`'s counterpart), so the caller can
   * build a `WantedClose` without a second catalog lookup.
   */
  listUnofficialListedCloses(
    officialSource: string,
  ): Promise<
    readonly { readonly assetId: AssetId; readonly code: string; readonly date: BusinessDate }[]
  >;
  /**
   * Every recorded gap for a listed asset whose reason a later request may
   * still fill (`provider_unavailable`, `budget_exhausted`), any date — so a
   * day COTAHIST could not be read for is asked again on the next run,
   * however far outside that run's window it falls (BR-008-30, #171).
   */
  listRetryableListedGaps(): Promise<
    readonly { readonly assetId: AssetId; readonly code: string; readonly date: BusinessDate }[]
  >;
}

/** BCB SGS series 12 (CDI), 433 (IPCA), 11 (Selic), plus IBOV (FR-6.x). */
export interface IndexSeriesProvider {
  /**
   * Points dated `since` to `until`, both inclusive. The range is bounded
   * because the provider bounds it (#123: BCB refuses a daily-series window
   * over 10 years), so the caller walks a long backfill in windows it accepts.
   */
  fetchSeries(
    code: IndexSeriesCode,
    since: BusinessDate,
    until: BusinessDate,
  ): Promise<Result<readonly IndexSeriesPointRecord[], DomainError>>;
}

export interface TesouroPricePoint {
  /**
   * The catalogue code — B3's name for the title (`Tesouro Selic 2029`), so
   * the price lands on the asset the ledger holds (#152,
   * `core/quotes/tesouro-title.ts`).
   */
  readonly ticker: string;
  readonly date: BusinessDate;
  readonly price: Money;
  readonly source: string;
}

/**
 * Tesouro Transparente publishes one CSV covering every title for the day —
 * structurally a batch fetch, not "one ticker per call" like `QuoteProvider`,
 * which is why it is its own port rather than reusing `QuoteProvider`'s shape
 * (a deviation from the issue's Modules table — see the dispatch report).
 */
export interface TesouroPriceProvider {
  fetchDailyPrices(): Promise<Result<readonly TesouroPricePoint[], DomainError>>;
}

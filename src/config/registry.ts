import { z } from 'zod';

/**
 * SPEC-002 — the single validated registry. BR-002-01: introducing a new
 * tunable means adding an entry here, never a literal anywhere else in the
 * application. AR-40: every key carries a Zod schema, a default and the
 * levels permitted to set it, checked at process start.
 *
 * This file is deliberately framework-free (only `zod`), so it can be
 * imported from a unit test, `core/`-adjacent code, or the web/worker
 * entrypoints without pulling in Drizzle or Next — nothing here reads the
 * database or the environment.
 */

/**
 * BR-002-02: resolution order is default → deployment → tenant → user, most
 * specific wins. `tenant` exists as a level for keys that outgrow a single
 * user in the future (DL-002-06); no key in the v1 registry below declares it,
 * which is expected, not a bug.
 */
export const CONFIG_LEVELS = ['deployment', 'tenant', 'user'] as const;
export type ConfigLevel = (typeof CONFIG_LEVELS)[number];

/**
 * SPEC-022 BR-022-13 — where a user-level key is rendered. `preferences` is
 * the account menu's Preferências; each `settings.*` is the Configurações
 * section of the feature the key tunes (BR-022-05). Every surface is mounted
 * by exactly one page through `ParameterForm`, so a new key with a surface
 * needs no screen change (DESIGN.md DS-30).
 */
export const PARAMETER_SURFACES = [
  'preferences',
  'settings.import',
  'settings.wallets',
  'settings.watch',
] as const;
export type ParameterSurface = (typeof PARAMETER_SURFACES)[number];

export interface RegistryEntryDef<T = unknown> {
  /** Duplicated from the object key so callers iterating `Object.values` never lose it. */
  readonly key: string;
  readonly schema: z.ZodType<T>;
  readonly default: T;
  /** Levels permitted to set this key (BR-002-03). Read level is always all four. */
  readonly levels: readonly ConfigLevel[];
  readonly description: string;
  /**
   * Human-readable permitted range, used in the boot-failure message
   * (BR-002-04 requires the key, the offending value *and* the permitted
   * range) and in the operator-facing effective-config view.
   */
  readonly range: string;
  /**
   * SPEC-022 BR-022-13 / DL-022-10 — the screen a **user-level** key renders
   * on. Personal preferences stay in Preferências; a key that tunes a feature
   * with a Configurações section renders in that section instead. Present on
   * every key whose `levels` include `'user'` and on no other key — a
   * deployment-only key has no UI at all (SPEC-002 Out of Scope). Checked by
   * `registry.test.ts`, so a new user-level key cannot ship without one.
   */
  readonly surface?: ParameterSurface;
}

/**
 * SPEC-002 initial registry — one entry per row of the spec's "Initial
 * registry" table. Kept as a single `satisfies`-checked object literal so
 * each key's schema/default types round-trip through `ConfigValue<K>` below
 * without a hand-written union.
 */
export const REGISTRY = {
  'quotes.cadence_minutes': {
    key: 'quotes.cadence_minutes',
    // BR-002-04 / DL-002-01: `0` must fail, never be read as "poll continuously".
    schema: z.number().int().min(1).max(1440),
    default: 30,
    levels: ['deployment'],
    description:
      'Floor on minutes between two polls of one asset during market hours (SPEC-008 BR-008-02).',
    range: 'integer, 1–1440',
  },
  'quotes.ondemand_reserve_pct': {
    key: 'quotes.ondemand_reserve_pct',
    schema: z.number().int().min(0).max(100),
    default: 10,
    levels: ['deployment'],
    description: 'Percent of the request quota reserved for on-demand requests (FR-6.21).',
    range: 'integer percent, 0–100',
  },
  'quotes.request_quota': {
    key: 'quotes.request_quota',
    schema: z.number().int().min(1),
    default: 1000,
    levels: ['deployment'],
    description:
      "Provider request quota per rolling window — brapi's free plan (SPEC-008 BR-008-19). The provider's own report caps spending when it sends one.",
    range: 'positive integer',
  },
  'quotes.quota_window_days': {
    key: 'quotes.quota_window_days',
    schema: z.number().int().min(1).max(31),
    default: 30,
    levels: ['deployment'],
    description: "Length in days of the provider's rolling quota window (SPEC-008 BR-008-19).",
    range: 'integer, 1–31',
  },
  'quotes.intraday_polls_per_asset': {
    key: 'quotes.intraday_polls_per_asset',
    schema: z.number().int().min(1).max(28),
    default: 3,
    levels: ['deployment'],
    description:
      'Intraday polls per asset per session, spread over it; the daily allowance then covers as many assets as fit (SPEC-008 BR-008-22).',
    range: 'integer, 1–28',
  },
  'quotes.budget_alert_pct': {
    key: 'quotes.budget_alert_pct',
    schema: z.number().int().min(1).max(100),
    default: 70,
    levels: ['deployment'],
    description: 'Percent of the rolling-window quota that raises a budget alert (FR-6.13).',
    range: 'integer percent, 1–100',
  },
  'quotes.provider': {
    key: 'quotes.provider',
    // AR-03: QuoteProvider is a real port with a swappable implementation, but
    // v1 ships exactly one. Extend this enum, never widen it to a bare string.
    schema: z.enum(['brapi_free']),
    default: 'brapi_free',
    levels: ['deployment'],
    description: 'Which QuoteProvider adapter is active (FR-6.10).',
    range: "one of: 'brapi_free'",
  },
  'quotes.ondemand_rate_limit': {
    key: 'quotes.ondemand_rate_limit',
    // The spec table lists this default as "—" — unset. `null` means
    // unbounded rather than inventing a number the spec never gave.
    schema: z.number().int().min(1).nullable(),
    default: null,
    levels: ['deployment'],
    description:
      'Max on-demand quote requests per user per minute; null means unbounded (FR-6.22).',
    range: 'positive integer, or null for unbounded',
  },
  /**
   * SPEC-008 BR-008-29 (#113) — the request timeout for B3's public
   * `GetListedSupplementCompany` listed-companies endpoint
   * (`adapters/market-data/b3-listed-companies.ts`). A registry key rather
   * than a constant for the same reason `quotes.cotahist_timeout_ms` is one:
   * the refresh runs ahead of an import commit, so a hung request must not
   * hold that commit up indefinitely.
   */
  'quotes.b3_factor_timeout_ms': {
    key: 'quotes.b3_factor_timeout_ms',
    schema: z.number().int().min(1000).max(60000),
    default: 10000,
    levels: ['deployment'],
    description:
      "Request timeout for B3's public corporate-event-factor endpoint (SPEC-008 BR-008-29).",
    range: 'integer milliseconds, 1000–60000',
  },
  /**
   * SPEC-008 BR-008-29 — how long a stored fetch outcome stays fresh before
   * the refresh use case (`core/quotes/refresh-corporate-event-factors.ts`,
   * not yet wired to a caller — #113 PR-B) calls B3 again for that issuer. A
   * `failed` fetch ignores this and is always retried (BR-008-29: an
   * unreachable factor stays unconfirmed, but that state is not allowed to
   * persist past the next opportunity to check).
   */
  'quotes.b3_factor_refresh_days': {
    key: 'quotes.b3_factor_refresh_days',
    schema: z.number().int().min(1).max(90),
    default: 7,
    levels: ['deployment'],
    description:
      'Days a stored B3 corporate-event-factor fetch stays fresh before refresh; a failed fetch is always retried (SPEC-008 BR-008-29).',
    range: 'integer days, 1–90',
  },
  /**
   * SPEC-008 BR-008-09, DL-008-14 (#171) — when `quotes.close-capture` runs,
   * São Paulo local time, and from when worker-start catch-up counts today's
   * close as due. B3 publishes each day's COTAHIST file in the evening: in
   * September 2026 between 20:08 and 21:05 on most days, and as late as 00:23
   * the next day. A day not yet published at this time is fetched by the next
   * run or the next worker start.
   */
  'quotes.close_capture_time': {
    key: 'quotes.close_capture_time',
    schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    default: '22:00',
    levels: ['deployment'],
    description:
      "São Paulo time the daily official-close job runs, after B3 publishes the day's COTAHIST file (SPEC-008 BR-008-09).",
    range: "'HH:MM', 24-hour",
  },
  /**
   * SPEC-008 BR-008-30 (#171) — how many days of one year a single run must
   * need before it downloads that year's annual COTAHIST file (~80 MB) instead
   * of one daily file (~0.5 MB) per day.
   */
  'quotes.cotahist_annual_min_days': {
    key: 'quotes.cotahist_annual_min_days',
    schema: z.number().int().min(1).max(366),
    default: 100,
    levels: ['deployment'],
    description:
      "Days of one year needed before closes are read from B3's annual COTAHIST file rather than daily files (SPEC-008 BR-008-30).",
    range: 'integer days, 1–366',
  },
  /**
   * SPEC-008 BR-008-30 (#171) — the request timeout for a COTAHIST download,
   * body included. Worker-start catch-up runs before any schedule is
   * registered, so a server that never answers must not hold the worker back.
   */
  'quotes.cotahist_timeout_ms': {
    key: 'quotes.cotahist_timeout_ms',
    schema: z.number().int().min(5000).max(900000),
    default: 300000,
    levels: ['deployment'],
    description:
      'Request timeout for one B3 COTAHIST file download, body included (SPEC-008 BR-008-30).',
    range: 'integer milliseconds, 5000–900000',
  },
  'market.trading_calendar': {
    key: 'market.trading_calendar',
    // The calendar *data* (B3 holidays) is out of this spec's scope — this key
    // only selects which named calendar the TradingCalendar port loads.
    schema: z.enum(['B3']),
    default: 'B3',
    levels: ['deployment'],
    description: 'Which trading calendar dataset the TradingCalendar port uses (FR-6.6).',
    range: "one of: 'B3'",
  },
  'personal.catchup_max_days': {
    key: 'personal.catchup_max_days',
    // SPEC-021 BR-021-28: how many missed business days worker-start catch-up
    // covers. `0` is refused rather than read as "catch-up off" — a disabled
    // catch-up would silently leave every missed close unrecorded, neither
    // recovered nor marked as a gap. 90 business days is a generous ceiling
    // on one run's own window; #171's COTAHIST source carries B3's whole
    // history regardless, so this bounds how much of an absence one run
    // recovers, not what is recoverable at all.
    schema: z.number().int().min(1).max(90),
    default: 30,
    levels: ['deployment'],
    description:
      'SPEC-021 BR-021-28: maximum business days of missed closes backfilled when the worker starts.',
    range: 'integer business days, 1–90',
  },
  'import.staleness_days': {
    key: 'import.staleness_days',
    schema: z.number().int().min(1).max(365),
    default: 30,
    levels: ['deployment', 'user'],
    surface: 'settings.import',
    description: 'Days since last import before a staleness reminder is due (FR-4.2).',
    range: 'integer, 1–365',
  },
  'import.reminder_enabled': {
    key: 'import.reminder_enabled',
    schema: z.boolean(),
    default: false,
    levels: ['user'],
    // SPEC-022 BR-022-13 names reminders as a personal preference: whether
    // the account wants the e-mail is the person's call, while the staleness
    // window it fires on tunes Importar.
    surface: 'preferences',
    description: 'Opt-in staleness reminder emails (FR-4.3).',
    range: 'boolean',
  },
  'import.max_upload_mb': {
    key: 'import.max_upload_mb',
    schema: z.number().int().min(1).max(100),
    default: 10,
    levels: ['deployment'],
    description: 'Maximum accepted extract size in megabytes (FR-2.4).',
    range: 'integer, 1–100',
  },
  /**
   * SPEC-005 BR-005-20b (#113) — a split/grupamento ratio derived from
   * custody data is confirmed against B3's published factor only when the
   * factor's `lastDatePrior` falls within this many days of the derived
   * event. Outside the window, or with no factor at all, the event stays
   * unclassified rather than confirmed against an unrelated event.
   */
  'import.corporate_event_factor_window_days': {
    key: 'import.corporate_event_factor_window_days',
    schema: z.number().int().min(0).max(60),
    default: 7,
    levels: ['deployment'],
    description:
      "Days a derived split/grupamento ratio may fall from B3's published lastDatePrior and still be confirmed by it (SPEC-005 BR-005-20b).",
    range: 'integer days, 0–60',
  },
  /**
   * SPEC-005 BR-005-20b — how far back a `Fração em Ativos` debit row may
   * look, within the same import plus the active ledger, for the
   * split/grupamento/bonificação event it originated from. The configured
   * default is **60 calendar days** (#113 decision 35, widened by #128 D1).
   *
   * DL-005-10 set 45 as "the observed maximum (38) with a seven-day margin".
   * A real bonificação on 2025-12-23 left its `Fração em Ativos` on
   * 2026-02-09 — **48 days** — so 45 refused it `no_origin` and the fraction
   * stayed unclassified for good.
   *
   * **Widening is safe by construction.** The window only decides which
   * share-base events are *candidates*; correctness comes from `originOf`,
   * which demands an exact fractional-part equality and refuses
   * `ambiguous_origin` the moment two candidates match. So a wider window can
   * only ever turn a resolution into a refusal, never into a wrong
   * attribution. 60 keeps 12 days of margin over the observed maximum.
   */
  'import.fraction_origin_window_days': {
    key: 'import.fraction_origin_window_days',
    schema: z.number().int().min(0).max(365),
    default: 60,
    levels: ['deployment'],
    description:
      'Days a Fração em Ativos row may look back for the corporate event it originated from (SPEC-005 BR-005-20b).',
    range: 'integer days, 0–365',
  },
  /**
   * SPEC-005 BR-005-20b — how far a `Fração em Ativos` debit row may pair
   * with its `Leilão de Fração` credit on the same asset and institution
   * (#113's decision log #11: "fractions paired within one import plus the
   * active ledger").
   */
  'import.fraction_auction_window_days': {
    key: 'import.fraction_auction_window_days',
    schema: z.number().int().min(0).max(730),
    default: 180,
    levels: ['deployment'],
    description:
      'Days a Fração em Ativos row may pair with its Leilão de Fração credit on the same asset and institution (SPEC-005 BR-005-20b).',
    range: 'integer days, 0–730',
  },
  /**
   * SPEC-005 BR-005-20c (#121) — maximum span of the evidence rows that may
   * form one explicitly defined asset-conversion group. Core receives the
   * resolved value from its caller; this is the only default (SPEC-002).
   */
  'import.asset_conversion_window_days': {
    key: 'import.asset_conversion_window_days',
    schema: z.number().int().min(0).max(365),
    default: 45,
    levels: ['deployment'],
    description:
      'Days within which complete, unique asset-conversion evidence may form one group (SPEC-005 BR-005-20c).',
    range: 'integer days, 0–365',
  },
  /**
   * SPEC-005 BR-005-20d (#144) — how many days on or after an exercised
   * subscription's date a price-less `Atualização` credit on the main asset
   * may fall and still pair with it. No default in `core/ingestion` (SPEC-002):
   * the caller (`worker/handlers/import.ts`) resolves this and hands it to
   * `commitBatch` as
   * `CommitBatchInput.subscriptionCreditWindowDays`, exactly as the other
   * `import.*` windows are resolved and passed.
   */
  'import.subscription_credit_window_days': {
    key: 'import.subscription_credit_window_days',
    schema: z.number().int().min(0).max(730),
    default: 120,
    levels: ['deployment'],
    description:
      'Days on or after an exercised subscription that its Atualização credit may fall and still pair with it (SPEC-005 BR-005-20d).',
    range: 'integer days, 0–730',
  } /**
   * SPEC-005 BR-005-20d (#144) — calendar days of history the pre-commit close
   * backfill requests before a subscription credit's date, and how recent a
   * stored close must be for that date to count as already covered (DL-005-22).
   * It never bounds which close prices the subscription: that is the nearest
   * earlier stored close however old (#144 D2). Resolved by
   * `worker/handlers/import.ts` and handed to `fetchClosesForDates`.
   */,
  'import.subscription_close_lookback_days': {
    key: 'import.subscription_close_lookback_days',
    schema: z.number().int().min(1).max(60),
    default: 10,
    levels: ['deployment'],
    description:
      'Days of price history fetched before a subscription credit, and how recent a stored close must be to skip the fetch (SPEC-005 BR-005-20d).',
    range: 'integer days, 1–60',
  },

  'reports.concentration_threshold_pct': {
    key: 'reports.concentration_threshold_pct',
    schema: z.number().int().min(1).max(100),
    default: 20,
    levels: ['user'],
    // BR-022-13 moves a key only to a feature *with* a Configurações section,
    // and Relatórios has none (BR-022-05) — so the report thresholds stay with
    // the other report display defaults (#207 Decision log).
    surface: 'preferences',
    description: 'Position weight that triggers a concentration flag (FR-5.24).',
    range: 'integer percent, 1–100',
  },
  /**
   * SPEC-011 BR-011-04: "asset class is the default grouping at portfolio
   * scope; individual asset is the default within a single-wallet scope. Both
   * are user-configurable." Two scopes, two defaults, therefore two keys — one
   * key could not express the second half of the rule.
   */
  'reports.default_grouping': {
    key: 'reports.default_grouping',
    // 'sector' is one of BR-011-03's five dimensions and was missing here,
    // which made it the one grouping a user could select but never default to.
    schema: z.enum(['asset_class', 'wallet', 'asset', 'sector', 'institution']),
    default: 'asset_class',
    levels: ['user'],
    surface: 'preferences',
    description: 'Default grouping dimension at portfolio scope (FR-5.28, SPEC-011 BR-011-04).',
    range: "one of: 'asset_class', 'wallet', 'asset', 'sector', 'institution'",
  },
  'reports.default_grouping_wallet_scope': {
    key: 'reports.default_grouping_wallet_scope',
    schema: z.enum(['asset_class', 'wallet', 'asset', 'sector', 'institution']),
    // Inside one wallet the user has already answered "what am I exposed to"
    // by choosing the wallet, so the useful first question becomes "what is
    // actually in here" — which is asset-level.
    default: 'asset',
    levels: ['user'],
    surface: 'preferences',
    description: 'Default grouping dimension within a single-wallet scope (SPEC-011 BR-011-04).',
    range: "one of: 'asset_class', 'wallet', 'asset', 'sector', 'institution'",
  },
  'reports.benchmarks': {
    key: 'reports.benchmarks',
    schema: z.array(z.enum(['CDI', 'IPCA', 'IBOV'])).min(1),
    default: ['CDI', 'IPCA', 'IBOV'],
    levels: ['user'],
    surface: 'preferences',
    description: 'Benchmark series shown alongside the user’s own return (FR-5.4).',
    range: "non-empty array of: 'CDI', 'IPCA', 'IBOV'",
  },
  'reports.twr_xirr_divergence_points': {
    key: 'reports.twr_xirr_divergence_points',
    schema: z.number().int().min(1).max(5000),
    // 200 bp = 2 percentage points = `DEFAULT_DIVERGENCE_POINTS` in
    // `core/reporting/performance/xirr.ts`. Kept identical on purpose: a
    // registry default that disagreed with the domain default would make the
    // explanation appear at one threshold in tests and another in the app.
    default: 200,
    levels: ['deployment', 'user'],
    surface: 'preferences',
    // SPEC-012 BR-012-04 / DL-012-02: how far apart the two returns must be
    // before the gap is explained inline. A threshold, so it is config rather
    // than a constant (SPEC-002). Expressed in basis points because the two
    // figures being compared are rates: 500 bp is five percentage points.
    description:
      'Basis points of TWR-vs-XIRR divergence before the inline explanation appears (FR-5.5).',
    range: 'integer, 1–5000 (basis points)',
  },
  /**
   * SPEC-017 BR-017-15 — how far a targeted asset may sit from the target the
   * *user themselves* set before it is flagged.
   *
   * A config key rather than a constant for the reason SPEC-002 exists, and
   * for one specific to this spec: SPEC-017's whole regulatory footing is that
   * **every number originates with the user** (DL-017-01). A tolerance
   * hard-coded in the domain would be the product volunteering a threshold —
   * the one thing the feature is not permitted to do. `levels: ['user']` is
   * therefore not a convenience, it is the rule: 5 is a starting point the
   * account owner can move, and AC-9 requires moving it to change which assets
   * flag with no deploy.
   *
   * Percentage **points**, not a percentage: it is compared against
   * `|current − target|`, and both sides of that subtraction are already
   * percentages of the wallet.
   */
  'wallets.drift_tolerance_pp': {
    key: 'wallets.drift_tolerance_pp',
    // Non-integer on purpose — 0,5 pp is a legitimate tolerance for a wallet
    // of four assets, where a whole point is a quarter of a target. `0` is
    // permitted and means "flag any drift at all", which is a coherent
    // instruction rather than the disabled-by-mistake reading
    // `quotes.cadence_minutes` had to exclude (DL-002-01).
    schema: z.number().min(0).max(100),
    default: 5,
    levels: ['user'],
    surface: 'settings.wallets',
    description:
      'Percentage points of drift from a wallet target before the asset is flagged (SPEC-017 BR-017-15).',
    range: 'number, 0–100 (percentage points)',
  },
  'ui.theme': {
    key: 'ui.theme',
    schema: z.enum(['system', 'light', 'dark']),
    default: 'system',
    levels: ['user'],
    surface: 'preferences',
    // DL-03: the persisted half of the three-state theming in globals.css.
    // 'system' stamps no class and lets prefers-color-scheme decide; the other
    // two stamp .light / .dark, which win over it.
    description: 'Interface theme — follow the operating system, or force light or dark (DL-03).',
    range: "one of: 'system', 'light', 'dark'",
  },
  'ui.hide_values': {
    key: 'ui.hide_values',
    schema: z.boolean(),
    default: false,
    levels: ['user'],
    surface: 'preferences',
    // SPEC-022 BR-022-25 / DL-022-06: on the account, not in browser storage,
    // because the server has to know it before the first paint.
    description:
      'Hide money amounts and value-chart labels on every screen; exports are never masked (SPEC-022 BR-022-24/27).',
    range: 'boolean',
  },
  'auth.session_idle_days': {
    key: 'auth.session_idle_days',
    schema: z.number().int().min(1).max(365),
    default: 30,
    levels: ['deployment'],
    description: 'Idle days before a session expires (FR-1.4).',
    range: 'integer, 1–365',
  },
  'retention.audit_months': {
    key: 'retention.audit_months',
    schema: z.number().int().min(1).max(120),
    default: 12,
    levels: ['deployment'],
    description: 'Months an AuditLog entry is retained before purge (FR-8.17).',
    range: 'integer, 1–120',
  },
  'retention.deletion_window_days': {
    key: 'retention.deletion_window_days',
    // DL-002-04: a compliance parameter is configurable only within a range
    // that cannot be set to an unlawful value — never down to 0 (immediate,
    // unrecoverable deletion) and never past a year.
    schema: z.number().int().min(7).max(365),
    default: 30,
    levels: ['deployment'],
    description: 'Grace window between a deletion request and irreversible purge (FR-8.12).',
    range: 'integer, 7–365',
  },
  /**
   * SPEC-018 BR-018-22/DL-018-05 — how long a sent opportunity email
   * suppresses the next one for the same asset.
   *
   * A config key rather than a constant because the trade it encodes is a
   * real one and the right number is not knowable in advance: BR-018-23
   * states plainly that a *genuine* second crossing inside the window is
   * suppressed exactly as a false one would be. If that case shows up in
   * practice the first response is to move this number, not to ship a
   * release.
   *
   * `levels: ['user']` as well as deployment, unlike every other key in this
   * file's notification block: how often an inbox may be written to is the
   * inbox owner's judgement, not the operator's. The floor is 1 hour rather
   * than 0 — a zero cooldown is "email me on every state change", which
   * BR-018-22 does not offer and which the ceiling on quote cadence would
   * make erratic rather than responsive.
   */
  'notifications.opportunity_cooldown_hours': {
    key: 'notifications.opportunity_cooldown_hours',
    schema: z.number().int().min(1).max(720),
    default: 24,
    levels: ['deployment', 'user'],
    // Tunes the e-mails SPEC-018's watch rules send — Observar preços.
    surface: 'settings.watch',
    description:
      'Hours a sent opportunity email suppresses further email for the same asset (SPEC-018 BR-018-22).',
    range: 'integer hours, 1–720',
  },
  /**
   * SPEC-018 BR-018-27 — a do-not-disturb window, in São Paulo wall-clock
   * time, during which no opportunity email is sent however the state moves.
   *
   * `null` by default, meaning no quiet window at all. That is not the same
   * as "email at any hour": BR-018-27's *other* half — market hours — is
   * already structural rather than configured, because evaluation happens
   * only when a quote is written and SPEC-008 BR-008-06 writes quotes only
   * while the B3 session is open. This key exists for the band a person wants
   * quiet *inside* those hours, which is the only part a schedule cannot
   * already infer.
   *
   * A `{ start, end }` pair of `HH:MM` strings rather than two integer keys:
   * the two bounds are one decision and are meaningless apart, and a window
   * whose halves could be set independently is a window that can be left
   * half-configured between two deploys. Deployment-only — the preferences
   * surface renders numbers, booleans, enums and arrays, and an object
   * control does not exist there (`src/app/parameter-form.tsx`).
   *
   * `start > end` is legal and means the window wraps midnight (22:00–07:00),
   * which is the common case; `start === end` is rejected, since it reads
   * equally as "no quiet window" (which `null` already says) and as "quiet
   * always" (which would disable the feature's email through a value that
   * looks like a time).
   */
  'notifications.quiet_hours': {
    key: 'notifications.quiet_hours',
    schema: z
      .object({
        start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      })
      .nullable()
      .refine((window) => window === null || window.start !== window.end, {
        message: 'start and end must differ',
      }),
    default: null,
    levels: ['deployment'],
    description:
      'São Paulo wall-clock window during which no opportunity email is sent; null means none (SPEC-018 BR-018-27).',
    range: "{ start: 'HH:MM', end: 'HH:MM' } with start ≠ end, or null",
  },
  'features.ingestion_adapters': {
    key: 'features.ingestion_adapters',
    schema: z.boolean(),
    default: false,
    levels: ['deployment'],
    description: 'Feature flag for non-xlsx IngestionPort adapters, e.g. Open Finance (FR-4.5).',
    range: 'boolean',
  },
  'alerts.queue_backlog_threshold': {
    key: 'alerts.queue_backlog_threshold',
    // SPEC-016 BR-016-13/BR-016-14: thresholds are config, not code. Read by
    // src/worker/index.ts's dead-letter consumer.
    schema: z.number().int().min(1),
    default: 50,
    levels: ['deployment'],
    description:
      'Pending jobs in the dead-letter queue that raise a background-job-backlog alert (BR-016-13).',
    range: 'positive integer',
  },
  'observability.worker_heartbeat_interval_seconds': {
    key: 'observability.worker_heartbeat_interval_seconds',
    schema: z.number().int().min(5).max(3600),
    default: 30,
    levels: ['deployment'],
    description: 'How often the worker writes its liveness heartbeat (AR-50).',
    range: 'integer seconds, 5–3600',
  },
  'observability.worker_heartbeat_stale_seconds': {
    key: 'observability.worker_heartbeat_stale_seconds',
    schema: z.number().int().min(5).max(7200),
    default: 120,
    levels: ['deployment'],
    description:
      '/api/health reports the worker unhealthy once its heartbeat is older than this (AR-50).',
    range: 'integer seconds, 5–7200',
  },
  'backup.retain_count': {
    key: 'backup.retain_count',
    schema: z.number().int().min(1).max(365),
    default: 14,
    levels: ['deployment'],
    description:
      'Encrypted database dumps the personal instance keeps; older ones are pruned only after a new backup succeeds (SPEC-021 BR-021-19).',
    range: 'integer, 1–365',
  },
  'notifications.email_provider': {
    key: 'notifications.email_provider',
    schema: z.enum(['log', 'resend']),
    default: 'log',
    levels: ['deployment'],
    description:
      'Transport for opportunity emails: log renders and logs without sending; resend delivers through the Resend API with RESEND_API_KEY (SPEC-021 BR-021-34).',
    range: 'log | resend',
  },
} as const satisfies Record<string, RegistryEntryDef>;

export type ConfigKey = keyof typeof REGISTRY;

export type ConfigValue<K extends ConfigKey> =
  (typeof REGISTRY)[K] extends RegistryEntryDef<infer T> ? T : never;

export function isConfigKey(value: string): value is ConfigKey {
  return Object.hasOwn(REGISTRY, value);
}

/**
 * Returns the registry entry for `key`, typed as `RegistryEntryDef<ConfigValue<K>>`
 * rather than the raw `(typeof REGISTRY)[K]` indexed-access type. The cast is
 * deliberate: TypeScript cannot keep a *generic* `K`'s indexed access
 * precisely tied to `ConfigValue<K>` through further generic call sites
 * (`resolveFromLayers`, `setConfigValue`, `authorizeConfigWrite`) without it —
 * `levels` in particular would otherwise infer as a union of differently-
 * shaped readonly tuples, and `.includes(level)` would not typecheck at all.
 * Callers passing a concrete literal key (the common case) lose nothing —
 * `ConfigValue<K>` resolves to that exact key's value type either way.
 */
export function registryEntry<K extends ConfigKey>(key: K): RegistryEntryDef<ConfigValue<K>> {
  return REGISTRY[key] as unknown as RegistryEntryDef<ConfigValue<K>>;
}

export const CONFIG_KEYS = Object.keys(REGISTRY) as readonly ConfigKey[];

/**
 * Keys a signed-in user may set themselves — what the SPEC-002 user-level
 * screens render, split across surfaces by `keysOnSurface` (SPEC-022
 * BR-022-13). Everything else is deployment-only and, per the spec's Out of
 * Scope, has no UI at all.
 */
export const USER_SETTABLE_KEYS = CONFIG_KEYS.filter((key) =>
  registryEntry(key).levels.includes('user'),
);

/**
 * SPEC-022 BR-022-13 — the user-settable keys one screen renders, in registry
 * order. Derived, never hand-listed: a key reaches a screen by naming its
 * `surface`, and `ParameterForm` renders whatever this returns.
 */
export function keysOnSurface(surface: ParameterSurface): readonly ConfigKey[] {
  return USER_SETTABLE_KEYS.filter((key) => registryEntry(key).surface === surface);
}

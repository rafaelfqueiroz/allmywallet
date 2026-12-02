import { execSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  CONFIG_KEYS,
  PARAMETER_SURFACES,
  REGISTRY,
  USER_SETTABLE_KEYS,
  isConfigKey,
  keysOnSurface,
  registryEntry,
  type ConfigKey,
} from './registry';

describe('registry', () => {
  it('has exactly the 22 keys from the SPEC-002 initial registry table, plus later additions', () => {
    // 18 keys from SPEC-002's own table, plus three SPEC-016 additions:
    // `alerts.queue_backlog_threshold` (BR-016-13/BR-016-14: thresholds are
    // config, not code) and the two `observability.worker_heartbeat_*`
    // cadence/threshold keys behind AR-50's health endpoint; plus one SPEC-011
    // addition, `reports.default_grouping_wallet_scope` — BR-011-04 specifies
    // a different default grouping inside a wallet and says both are
    // user-configurable, which one key cannot express; plus one design-system
    // addition, `ui.theme` (DL-03/DS-30 — a user preference is a registry key,
    // so the SPEC-002 screen renders it with no other change); plus one
    // SPEC-012 addition, `reports.twr_xirr_divergence_points` — BR-012-04
    // fires an inline explanation past a threshold, and SPEC-002's whole
    // premise is that a threshold is configuration rather than a constant;
    // plus one SPEC-017 addition, `wallets.drift_tolerance_pp` — BR-017-15's
    // tolerance, which has to be the user's own number rather than one the
    // product volunteered (DL-017-01), so it is a key at `user` level rather
    // than a constant anywhere; plus two SPEC-018 additions,
    // `notifications.opportunity_cooldown_hours` (BR-018-22, the window a
    // sent email suppresses the next one for) and
    // `notifications.quiet_hours` (BR-018-27, the band inside market hours
    // that stays silent) — both are the tunables DL-018-05's accepted trade
    // is adjusted through, which is precisely why they are not constants;
    // plus one SPEC-021 addition, `personal.catchup_max_days` (BR-021-28, the
    // bound on how far worker-start catch-up reaches back); plus five #113
    // additions — `quotes.b3_factor_timeout_ms` and
    // `quotes.b3_factor_refresh_days` (SPEC-008 BR-008-29, the B3
    // listed-companies factor fetch's timeout and staleness window) and
    // `import.corporate_event_factor_window_days`,
    // `import.fraction_origin_window_days` and
    // `import.fraction_auction_window_days` (SPEC-005 BR-005-20b, the three
    // day-windows the commit-time ratio confirmation and fraction-auction
    // pairing are bounded by, per decision log #11); plus #121's
    // `import.asset_conversion_window_days` (SPEC-005 BR-005-20c); plus
    // #144's `import.subscription_credit_window_days` (SPEC-005 BR-005-20d,
    // how many days after an exercised subscription its `Atualização` credit
    // may fall and still pair with it) and
    // `import.subscription_close_lookback_days` (how much close history the
    // pre-commit backfill fetches before each credit); plus #171's
    // `quotes.close_capture_time`, `quotes.cotahist_annual_min_days` and
    // `quotes.cotahist_timeout_ms` (SPEC-008 BR-008-09/30, when the official
    // close is read from B3's COTAHIST and how).
    // Plus #206's `ui.hide_values` (SPEC-022 BR-022-25, value masking as an
    // account preference the server applies); and #271's replacement of
    // `quotes.monthly_quota` and `quotes.degradation_ladder` by
    // `quotes.request_quota`, `quotes.quota_window_days` and
    // `quotes.intraday_polls_per_asset` (SPEC-008 BR-008-19/22, a net +1).
    expect(CONFIG_KEYS).toHaveLength(43);
  });

  it('every entry’s own key field matches the object key it is stored under (guards against copy/paste typos)', () => {
    for (const key of CONFIG_KEYS) {
      expect(REGISTRY[key].key).toBe(key);
    }
  });

  // BR-002-04: "every key declares a type and permitted range". A default
  // that fails its own schema would make every deployment boot-fail on day
  // one — this is the safety net for that.
  it('every default value satisfies its own schema', () => {
    for (const key of CONFIG_KEYS) {
      const entry = REGISTRY[key];
      const result = entry.schema.safeParse(entry.default);
      expect(result.success, `default for "${key}" must satisfy its own schema`).toBe(true);
    }
  });

  // #128 D1: the owner's real AXIA7 bonificação (2025-12-23) left its Fração
  // em Ativos 48 calendar days later (2026-02-09), so #126's 45 refused it.
  it('uses the SPEC-005 BR-005-20b 60-calendar-day default for fraction origins', () => {
    expect(REGISTRY['import.fraction_origin_window_days'].default).toBe(60);
  });

  it('uses the SPEC-005 BR-005-20c 45-calendar-day default for asset conversions', () => {
    expect(REGISTRY['import.asset_conversion_window_days'].default).toBe(45);
  });

  it('SPEC-008 BR-008-19/22: the rolling-quota keys are bounded and their retired predecessors are gone', () => {
    expect(isConfigKey('quotes.monthly_quota')).toBe(false);
    expect(isConfigKey('quotes.degradation_ladder')).toBe(false);
    expect(REGISTRY['quotes.request_quota'].default).toBe(1000);
    expect(REGISTRY['quotes.request_quota'].schema.safeParse(0).success).toBe(false);
    expect(REGISTRY['quotes.quota_window_days'].default).toBe(30);
    expect(REGISTRY['quotes.quota_window_days'].schema.safeParse(32).success).toBe(false);
    expect(REGISTRY['quotes.quota_window_days'].schema.safeParse(1).success).toBe(true);
    expect(REGISTRY['quotes.intraday_polls_per_asset'].default).toBe(3);
    expect(REGISTRY['quotes.intraday_polls_per_asset'].schema.safeParse(29).success).toBe(false);
    expect(REGISTRY['quotes.intraday_polls_per_asset'].schema.safeParse(0).success).toBe(false);
  });

  it('quotes.cadence_minutes rejects 0 — DL-002-01: never silently "poll continuously"', () => {
    const result = REGISTRY['quotes.cadence_minutes'].schema.safeParse(0);
    expect(result.success).toBe(false);
  });

  it('every entry declares at least one permitted level', () => {
    for (const key of CONFIG_KEYS) {
      expect(REGISTRY[key].levels.length).toBeGreaterThan(0);
    }
  });

  it('isConfigKey narrows only real registry keys', () => {
    expect(isConfigKey('quotes.cadence_minutes')).toBe(true);
    expect(isConfigKey('not.a.real.key')).toBe(false);
  });

  it('USER_SETTABLE_KEYS is derived from the registry, not hand-maintained', () => {
    const expected = CONFIG_KEYS.filter((key) => registryEntry(key).levels.includes('user'));
    expect(USER_SETTABLE_KEYS).toEqual(expected);
    // Matches the spec table's "User" / "Deployment / user" rows exactly.
    expect(USER_SETTABLE_KEYS).toEqual([
      'import.staleness_days',
      'import.reminder_enabled',
      'reports.concentration_threshold_pct',
      'reports.default_grouping',
      // SPEC-011 BR-011-04: the wallet-scope default is a second, separately
      // configurable key — "both are user-configurable".
      'reports.default_grouping_wallet_scope',
      'reports.benchmarks',
      // SPEC-012 BR-012-04: the divergence threshold is user-settable because
      // "material" is a judgement — an investor who aports monthly sees the
      // two returns separate routinely and may want a wider band before the
      // page starts explaining it to them.
      'reports.twr_xirr_divergence_points',
      // SPEC-017 BR-017-15: how far a holding may sit from a target the user
      // set before it is flagged. AC-9 requires changing it to change which
      // assets flag with no deploy, which is what a registry key at `user`
      // level buys — and DL-017-01 requires the threshold to be theirs rather
      // than one the product volunteered.
      'wallets.drift_tolerance_pp',
      // DS-30: the design system's theme toggle is a registry key rather than
      // a bespoke settings control, so the generated preferences screen picks
      // it up with no change of its own.
      'ui.theme',
      // SPEC-022 BR-022-25: masking follows the account to another device.
      'ui.hide_values',
      // SPEC-018 BR-018-22: how often the product may write to an inbox is
      // the inbox owner's judgement, not the operator's — and BR-018-23's
      // accepted cost (a genuine second crossing suppressed) is one only the
      // person receiving the email can decide is worth paying.
      'notifications.opportunity_cooldown_hours',
    ] satisfies ConfigKey[]);
  });

  // SPEC-022 BR-022-13 / DL-022-10 — the Preferências split is derived from
  // the registry, so the registry is where it is checked.
  it('every user-level key has exactly one surface, and no deployment-only key has one', () => {
    for (const key of CONFIG_KEYS) {
      const entry = registryEntry(key);
      if (entry.levels.includes('user')) {
        expect(PARAMETER_SURFACES, key).toContain(entry.surface);
      } else {
        expect(entry.surface, key).toBeUndefined();
      }
    }
  });

  it('the surfaces partition the user-settable keys', () => {
    const rendered = PARAMETER_SURFACES.flatMap((surface) => keysOnSurface(surface));
    expect([...rendered].sort()).toEqual([...USER_SETTABLE_KEYS].sort());
  });

  it('Preferências holds only personal preferences (BR-022-13)', () => {
    expect(keysOnSurface('preferences')).toEqual([
      'import.reminder_enabled',
      'reports.concentration_threshold_pct',
      'reports.default_grouping',
      'reports.default_grouping_wallet_scope',
      'reports.benchmarks',
      'reports.twr_xirr_divergence_points',
      'ui.theme',
      'ui.hide_values',
    ] satisfies ConfigKey[]);
    expect(keysOnSurface('settings.import')).toEqual(['import.staleness_days']);
    expect(keysOnSurface('settings.wallets')).toEqual(['wallets.drift_tolerance_pp']);
    expect(keysOnSurface('settings.watch')).toEqual(['notifications.opportunity_cooldown_hours']);
  });

  it('no key in the registry is a plausible secret name (AR-43/BR-002-08 — secrets never enter the registry)', () => {
    const secretLike = /secret|password|token|dsn|credential/i;
    for (const key of CONFIG_KEYS) {
      expect(secretLike.test(key)).toBe(false);
    }
  });

  // AC: "Grepping the codebase for the registry's default values finds them
  // only in the registry definition." Checked against defaults distinctive
  // enough that a match elsewhere in src/ is meaningful rather than a
  // coincidence — `true`, `false`, `30` or `10` appear all over the codebase
  // for unrelated reasons and would make this test pure noise.
  it('static: distinctive default values appear only in registry.ts', () => {
    // quotes.provider ('brapi_free') are
    // distinctive enough that a match elsewhere is meaningful. Small ints
    // (10, 12, 20, 30, 70, 100) and booleans are excluded deliberately —
    // they occur throughout the codebase for unrelated reasons and would
    // make this check pure noise rather than a real signal.
    for (const needle of ['brapi_free']) {
      const matches = grepSrcExcludingRegistry(needle);
      expect(
        matches,
        `"${needle}" must appear only in src/config/registry.ts, found in:\n${matches.join('\n')}`,
      ).toEqual([]);
    }
  });
});

function grepSrcExcludingRegistry(needle: string): string[] {
  try {
    const output = execSync(
      `grep -rl --include='*.ts' --include='*.tsx' -F ${JSON.stringify(needle)} src`,
      { cwd: process.cwd(), encoding: 'utf-8' },
    );
    return output
      .split('\n')
      .filter(Boolean)
      .filter((path) => !path.endsWith('src/config/registry.ts') && !path.includes('.test.'));
  } catch (error) {
    // grep exits 1 when there are no matches at all — that is a pass, not a failure.
    const execError = error as { status?: number };
    if (execError.status === 1) return [];
    throw error;
  }
}

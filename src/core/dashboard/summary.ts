import { PROVIDER_DELAY_MINUTES } from '@/core/quotes/intraday-plan';
import { BusinessDate } from '@/core/shared/clock';
import type { AssetId, ImportBatchId } from '@/core/shared/ids';
import type { Money, Quantity } from '@/core/shared/money';
import type { ReportQueryResult } from '@/core/reporting/base-query';
import type { ReceivedEarning, ReportHolding } from '@/core/reporting/ports';
import { daysInMonth, monthsBefore } from '@/core/reporting/period';
import { totalReceived, yearOverYear } from '@/core/reporting/earnings/received';
import { unrealizedResult, type UnrealizedResult } from '@/core/reporting/composition/result';
import type { DailyValuationSnapshot } from '@/core/valuation/ports';
import type { NeedsAttentionRow } from '@/core/ingestion/ports';
import {
  ATTENTION_RESOLUTIONS,
  attentionResolutionOf,
  type AttentionResolution,
} from '@/core/ingestion/attention-resolution';
import type { ReconciliationReport } from '@/core/ingestion/reconcile';
import { daysSinceImport, isImportStale } from '@/core/ingestion/staleness';
import type { ContractMissingRate } from '@/core/onboarding/ports';
import type { PendingAllocation } from '@/core/wallets/pending';

/**
 * **The authenticated landing screen** — the one #98 exists to create, because
 * three rules in closed specs require it and had nowhere to live:
 * SPEC-005 BR-005-26 (reconciliation status), SPEC-010 BR-010-12 (purchases
 * awaiting allocation) and SPEC-016 BR-016-02 / FR-8.29 (a 2s p95 budget on a
 * screen that did not exist). SPEC-001 BR-001-04's "routes to onboarding" was
 * unmet for the same reason.
 *
 * **Nothing here computes a figure.** Every number on this screen has already
 * been computed somewhere else and is being *re-presented*:
 *
 *  - the portfolio total is `ReportQueryResult.report.total.value` — the same
 *    fold over the same valued holdings that SPEC-013's headline and SPEC-015's
 *    scope total read, produced by the same call to `runReportQuery`. It is not
 *    a second opinion about the same money, which is the only arrangement under
 *    which the dashboard and the Patrimônio report cannot disagree (BR-013-12);
 *  - the reconciliation report is what `reconcile.ts` computed at commit time
 *    and `import_batches.reconciliation` persisted;
 *  - the pending allocations are `listPendingAllocations`' own output;
 *  - staleness is `core/ingestion/staleness.ts`, resolved against the user's
 *    own `import.staleness_days`.
 *
 * That is deliberate rather than lazy. A dashboard is exactly where somebody
 * would be tempted to recompute "just the headline" from the ledger, and
 * SPEC-016 BR-016-05 forbids it — `tests/structural/reports-read-snapshots.ts`
 * scans this directory under the same absolute rule it applies to
 * `core/reporting/`.
 *
 * Pure and framework-free (AR-01): every input arrives from the loader
 * (`src/app/(app)/dashboard/data.ts`), which gathers them inside **one**
 * `withTenant` transaction so the value, the queue and the reconciliation
 * status all describe one consistent view of the tenant's data.
 */

// ---------------------------------------------------------------------------
// Portfolio value (BR-020-27, BR-011-16)
// ---------------------------------------------------------------------------

/**
 * SPEC-020 BR-020-27 — "before the first import the dashboard shows an explicit
 * onboarding empty state, **not zeros**. A portfolio displayed as R$ 0,00 is a
 * false claim; an empty state is the truth."
 *
 * **Two empties, not one**, and the distinction is the whole reason this is a
 * union rather than a nullable `Money`:
 *
 *  - `onboarding` — nothing is held and nothing was ever imported. This is the
 *    first-run user, and the honest sentence is "there is nothing here yet;
 *    here is how to bring your data in".
 *  - `no_holdings` — nothing is held, but custody data *has* been imported.
 *    Telling this user to import their extract would be telling them to do
 *    something they have already done; their portfolio is genuinely empty
 *    today, which is a different fact and a different sentence.
 *
 * Collapsing the two would have been simpler and would have lied to one of
 * them. Neither renders a figure: BR-020-27 forbids the zero in both cases,
 * because "you hold nothing" and "we have nothing" look identical as R$ 0,00.
 */
export type DashboardPortfolio =
  | { readonly kind: 'onboarding' }
  | { readonly kind: 'no_holdings' }
  | {
      readonly kind: 'valued';
      /** BR-013-12 — the same total the Patrimônio and Composição reports show. */
      readonly value: Money;
      readonly markers: ValuationMarkers;
      /**
       * SPEC-022 BR-022-07 — the Dashboard's other headline figures, the ones
       * Portfólio › Patrimônio leads with: *valor aplicado* and the unrealised
       * result over it. Both are the same report's own totals (`costBasis`,
       * and BR-015-08's subtraction through `unrealizedResult`), so the two
       * screens cannot disagree about them either.
       */
      readonly costBasis: Money;
      /** SPEC-007 DL-007-12 — any constituent cost is an estimate. */
      readonly costEstimated: boolean;
      readonly result: UnrealizedResult;
      /** #233 — the *patrimônio* against the last month-end snapshot. */
      readonly sinceMonthEnd: ValueSinceMonthEnd;
    };

/**
 * #233 / SPEC-022 BR-022-07 — "+2,14% (+R$ 13.689,37) vs. 30/09/2026" under
 * the *patrimônio*: today's figure against the close of the previous month.
 *
 * Both ends are figures SPEC-013 already holds. `value` is the report's own
 * total (BR-013-12), and the opening is `findSnapshotBefore` the first of the
 * month — the snapshot SPEC-013 BR-013-02 opens a period with — so this is the
 * Patrimônio line's growth from that close to its live endpoint. The change is
 * in value, contributions included: it says how the figure above moved, not
 * what the market did (that is SPEC-012's question, and Relatórios' screen).
 *
 * `none` before the first month-end snapshot — a tenant whose history begins
 * this month has no close to compare against, and a "+100 %" from an implied
 * zero would be arithmetic, not a fact (BR-020-27's spirit).
 */
export type ValueSinceMonthEnd =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'available';
      /** The snapshot's own date — the last close on or before the month's end. */
      readonly asOf: BusinessDate;
      readonly change: Money;
      /** `null` when the opening value is not positive — growth from zero is not a percentage. */
      readonly ratio: Money | null;
    };

/**
 * #233 / SPEC-014 — the current month's received *proventos*, against the
 * previous month's, for "Proventos em outubro … −8,30% (−R$ 116,23) vs.
 * setembro".
 *
 * **Calendar months, as the frame draws them**: the current month to today
 * against the whole previous month. That is not BR-014-07's equal-length
 * window, and is not meant to be — the card answers "how is this month going
 * against last month", and links to Relatórios › Proventos for the report's
 * own comparison.
 *
 * `none_yet` before the first *provento* (BR-020-27's spirit): "R$ 0,00 em
 * outubro" to a user who has never received anything reads as a month that
 * paid nothing, when there is no income history at all.
 */
export type DashboardEarnings = EarningsMonth &
  (
    | { readonly kind: 'none_yet' }
    | {
        readonly kind: 'received';
        /** The Earnings report's own total for the month to date (BR-014-01). */
        readonly amount: Money;
        readonly previousMonth: string;
        readonly change: Money;
        /** `null` when the previous month paid nothing — growth from zero is not a percentage (BR-014-07). */
        readonly ratio: Money | null;
      }
  );

/**
 * The month the card is about, and its range so far — the custom period the
 * card's link opens Relatórios › Proventos on, so the report's "Recebido no
 * período" is the figure the card shows.
 */
export interface EarningsMonth {
  /** `YYYY-MM`. */
  readonly month: string;
  readonly from: BusinessDate;
  readonly to: BusinessDate;
}

/** The two calendar months the Proventos card compares, resolved from `today`. */
export interface DashboardMonths {
  readonly current: EarningsMonth;
  readonly previous: EarningsMonth;
}

/**
 * The current month to `today`, and the whole month before it. AR-29:
 * calendar arithmetic on the fields, through `period.ts`, never through `Date`.
 *
 * `current.from` is also the date the month-end snapshot precedes:
 * `findSnapshotBefore(current.from)` is the last close of the previous month.
 */
export function dashboardMonths(today: BusinessDate): DashboardMonths {
  const month = today.slice(0, 7);
  const from = BusinessDate.of(`${month}-01`);
  const previousFrom = monthsBefore(from, 1);
  const previousMonth = previousFrom.slice(0, 7);
  const [year, index] = previousMonth.split('-').map(Number) as [number, number];
  return {
    current: { month, from, to: today },
    previous: {
      month: previousMonth,
      from: previousFrom,
      to: BusinessDate.of(`${previousMonth}-${String(daysInMonth(year, index)).padStart(2, '0')}`),
    },
  };
}

/**
 * SPEC-009 AC-3/AC-9/AC-11 — **how this total was priced**, at portfolio grain.
 *
 * `HoldingMarkers` (`app/(app)/reports/_components/`) already makes this
 * argument per row, and its header records the defect that produced it: the
 * engine distinguishes three different things and the screen collapsed them
 * into one "Estimado" badge. The dashboard shows a single number over an entire
 * portfolio, which is the place that collapse costs the most — one caveat
 * covering every holding has to be the *right* caveat, because there is no row
 * beneath it to look at.
 *
 *  - `unpriced` (BR-009-13) — nothing could price these holdings, so they sit
 *    at acquisition cost. The figure is not a valuation at all for that part,
 *    and this is the only one of the three that asks the user to act.
 *  - `accrued` (BR-009-11) — computed from a contracted indexer rather than
 *    observed. A real figure, just not a market one.
 *  - `carriedForward` (BR-009-03 / BR-008-24) — a real observed close, from an
 *    earlier date. A weekend, a holiday, a trading halt — or, on the free quote
 *    tier, a poll the budget could not afford (PRD R5). Deliberately not folded
 *    into `accrued`: doing so would mark every Saturday's whole portfolio an
 *    estimate and drain the word of meaning. Deliberately not *dropped* either,
 *    which is what BR-008-24 forbids — "never shown as current when it is not".
 */
export interface ValuationMarkers {
  /** BR-011-15 / CR-1 — any component computed rather than observed. `accrued || unpriced > 0`. */
  readonly estimated: boolean;
  readonly accrued: boolean;
  /**
   * How many **positions** nothing could price. Zero is the ordinary case.
   *
   * Positions, not holdings, and the distinction is the whole reason this is a
   * fold rather than a filter's `length`. `buildHoldingSet` emits one
   * `ReportHolding` per *wallet slice* of a position — every allocation plus the
   * unallocated remainder — and copies `needsAttention` onto each slice
   * unchanged, deliberately ("value and quantity divide between wallets; how
   * the price was obtained does not"). So one unpriceable CDB filed across
   * three carteiras is three holdings, and counting holdings told the user
   * *"3 posições não puderam ser precificadas"* about a single position — with
   * no row beneath the badge to reconcile it against, which is exactly the
   * situation `ValuationMarkers` exists to handle honestly.
   *
   * Counted at `(asset, institution)`, which is SPEC-007 BR-007-08's position
   * grain and therefore the unit the user can go and look at.
   */
  readonly unpriced: number;
  readonly carriedForward: boolean;
  /**
   * The **oldest** price date behind the total, across the holdings priced from
   * an earlier close. The oldest rather than the newest, because `quotedAt`
   * below is already the high-water mark and a screen carrying only that is the
   * one BR-008-24 describes: a *patrimônio* three weeks behind the market under
   * a line saying the quotes are half an hour old. `null` when nothing is
   * carried forward.
   */
  readonly oldestPriceDate: BusinessDate | null;
}

/** SPEC-009's three facts, folded over the scoped holdings. */
export function valuationMarkers(holdings: readonly MarkedHolding[]): ValuationMarkers {
  let accrued = false;
  let oldestPriceDate: BusinessDate | null = null;
  const unpricedPositions = new Set<string>();

  for (const holding of holdings) {
    // `basis` is the accrual's own evidence (indexer, rate, business days), so
    // its presence is what separates "computed from a contract" from "fell back
    // to cost" — the two causes of `estimated` that a single flag cannot tell
    // apart. `HoldingMarkers` makes the same test per row.
    if (holding.estimated && holding.basis !== null) accrued = true;
    if (holding.needsAttention !== null) {
      // De-duplicated across wallet slices — see `unpriced`'s own note.
      unpricedPositions.add(`${holding.assetId}|${holding.institutionId ?? ''}`);
    }
    if (holding.carriedForward && holding.priceDate !== null) {
      if (oldestPriceDate === null || holding.priceDate < oldestPriceDate) {
        oldestPriceDate = holding.priceDate;
      }
    }
  }

  return {
    estimated: accrued || unpricedPositions.size > 0,
    accrued,
    unpriced: unpricedPositions.size,
    carriedForward: oldestPriceDate !== null,
    oldestPriceDate,
  };
}

/**
 * SPEC-008 BR-008-04, SPEC-005 BR-005-27/28, SPEC-013 BR-013-13 — the four
 * questions a figure on this screen has to be able to answer about itself.
 *
 * Kept outside `DashboardPortfolio` because they are facts about the *request*,
 * not about the money: a first-run user with no holdings still has a valuation
 * date and still has never imported, and both are worth saying.
 */
export interface DashboardFreshness {
  /** The date the figures are valued at. */
  readonly valuationAsOf: BusinessDate;
  /**
   * BR-008-04 — the provider's own as-of **instant** for the freshest quote
   * behind these holdings. An instant, not a date: a ~30-minute delay is
   * invisible at date resolution, and making it visible is this field's only
   * job. `null` when nothing held is priced by a live quote, the ordinary case
   * for a fixed-income-only portfolio.
   */
  readonly quotedAt: Date | null;
  /** BR-008-04's tier, in plain minutes: how often an intraday-set quote is refreshed (SPEC-008 BR-008-22). */
  readonly updateEveryMinutes: number;
  /** BR-008-01 — the provider's own quote delay, stated beside the update interval (a tier fact, not a setting). */
  readonly providerDelayMinutes: number;
  /** BR-008-24 — the scope's newest official close when it is later than its newest intraday quote; the header names it instead of `quotedAt`. */
  readonly officialCloseAt: BusinessDate | null;
  /** BR-005-27 — when custody data was last imported. `null` before the first import. */
  readonly lastImportAt: BusinessDate | null;
  /** `null` when there has never been an import — "never" is not a number of days. */
  readonly daysSinceImport: number | null;
  /** The resolved `import.staleness_days`; a user-level key, so this is their number, not the deployment's. */
  readonly thresholdDays: number;
  /** BR-005-28. Always `true` before the first import — see `staleness.ts` on why "never" is the strongest case, not the weakest. */
  readonly stale: boolean;
}

// ---------------------------------------------------------------------------
// Reconciliation status (BR-005-26)
// ---------------------------------------------------------------------------

/**
 * BR-005-26 — "portfolio reconciliation status (`reconciled` /
 * `discrepancies found` / `never reconciled`) is visible on the dashboard".
 *
 * Three states, where `reconcile.ts` persists only two: `never_reconciled` is
 * not a value any import ever wrote, it is the absence of one, and the rule
 * names it explicitly because "we have never checked" and "we checked and it
 * agreed" are opposite assurances that would otherwise render identically.
 */
export const DASHBOARD_RECONCILIATION_STATES = [
  'reconciled',
  'discrepancies_found',
  'never_reconciled',
] as const;
export type DashboardReconciliationState = (typeof DASHBOARD_RECONCILIATION_STATES)[number];

/** The most recent committed Posição batch that carries a reconciliation report. */
export interface ReconciliationSource {
  readonly batchId: ImportBatchId;
  readonly report: ReconciliationReport;
}

export interface DashboardReconciliation {
  readonly state: DashboardReconciliationState;
  /** BR-005-22 — the Posição date the comparison was made against. `null` when never reconciled. */
  readonly asOf: BusinessDate | null;
  /** Discrepancies the user has not yet accepted as an adjustment. Zero in the other two states. */
  readonly unresolvedCount: number;
  /**
   * Discrepancies the user **has** accepted (BR-005-25). Carried because
   * `reconciled` has two histories behind it and they are not the same
   * assurance: the comparison found nothing, or it found disagreements the user
   * has since settled. Saying "todas as quantidades bateram" to the second user
   * asserts something that did not happen.
   */
  readonly resolvedCount: number;
  /** The batch to open to see them (BR-005-23). `null` when never reconciled. */
  readonly batchId: ImportBatchId | null;
}

/**
 * **The stored `status` is deliberately not read here, and that is a bug fix,
 * not a shortcut.**
 *
 * `reconcile.ts` sets `status` once, at commit, from what the comparison found.
 * BR-005-25 then lets the user accept B3's figure for a discrepancy, and
 * `accept-adjustment.ts` marks that discrepancy `resolved: true` — but leaves
 * `status` exactly as it was. That is correct of the *batch*: the import really
 * did find a disagreement, and rewriting its record afterwards would erase what
 * happened.
 *
 * It is wrong of the **dashboard**, which is answering a question about now.
 * A user who has resolved every discrepancy has a reconciled portfolio, and a
 * permanent "discrepâncias encontradas" badge on the landing screen — with
 * nothing left behind it to act on — trains them to ignore the one indicator
 * that is supposed to mean something.
 *
 * So the state is derived from the `resolved` flags, and `unresolvedCount` is
 * what it is derived from. The batch's own record is untouched.
 */
export function reconciliationStatus(source: ReconciliationSource | null): DashboardReconciliation {
  if (source === null) {
    return {
      state: 'never_reconciled',
      asOf: null,
      unresolvedCount: 0,
      resolvedCount: 0,
      batchId: null,
    };
  }
  const unresolvedCount = source.report.discrepancies.filter(
    (discrepancy) => !discrepancy.resolved,
  ).length;
  return {
    state: unresolvedCount === 0 ? 'reconciled' : 'discrepancies_found',
    asOf: source.report.asOf,
    unresolvedCount,
    resolvedCount: source.report.discrepancies.length - unresolvedCount,
    batchId: source.batchId,
  };
}

// ---------------------------------------------------------------------------
// "Needs attention" (BR-010-12)
// ---------------------------------------------------------------------------

/**
 * SPEC-010 BR-010-12 — "purchases awaiting allocation appear in the same
 * 'Needs attention' queue used for unclassified imports, and on the
 * post-import summary **and dashboard** until resolved."
 *
 * One queue with two kinds of member rather than two lists, for the reason
 * SPEC-017 DL-017-08 already gave when it put out-of-balance wallets here
 * instead of building a second panel: BR-010-12 established *one* place to look
 * for "is there anything for me to do?", and a second surface splits the answer
 * across two screens.
 */
export type AttentionItem =
  | {
      /**
       * Rows a committed import left needing a decision — `unclassified` or
       * `invalid`, the pair `/import/[batchId]` already calls "needs
       * attention" — one item per batch **and per resolution**, so the entry
       * says what settles it and links to the one screen that does (SPEC-020
       * BR-020-18).
       *
       * SPEC-022 BR-022-35 (#215): an item never consists only of a batch and a
       * row count. `movements` names each asset and B3 movement type among its
       * rows; `resolution` is `attentionResolutionOf`'s.
       */
      readonly kind: 'import_rows';
      readonly batchId: ImportBatchId;
      readonly resolution: AttentionResolution;
      readonly count: number;
      /** Never empty. In asset-code order, then movement. */
      readonly movements: readonly AttentionMovement[];
    }
  | {
      /**
       * SPEC-020 BR-020-16/19 — a held fixed-income contract whose indexer or
       * rate could not be read. Valued at cost (SPEC-009 BR-009-13), so the
       * headline above is understated until the user supplies it.
       */
      readonly kind: 'fixed_income_rate';
      readonly assetId: AssetId;
      readonly assetCode: string | null;
      /** `false` when no position has been imported yet — see `ContractMissingRate.held`. */
      readonly held: boolean;
    }
  | {
      readonly kind: 'pending_allocation';
      readonly assetId: AssetId;
      /**
       * From the holding set this same query produced — a pending allocation is
       * by definition an asset the tenant holds, so the lookup hits. `null` is
       * carried rather than asserted because the alternative to a missing label
       * is throwing away a real item the user needs to see; the UI names the
       * queue entry generically instead of vanishing it.
       */
      readonly assetCode: string | null;
      readonly quantity: Quantity;
      readonly reason: PendingAllocation['reason'];
    };

/** One asset and B3 movement type among an `import_rows` item's rows. */
export interface AttentionMovement {
  readonly assetCode: string;
  /** B3's own `Movimentação` string, as the extract states it. */
  readonly movement: string;
  readonly count: number;
}

export interface AssetLabel {
  readonly code: string;
  readonly name: string;
}

/**
 * The slice of `ReportHolding` the markers fold reads. Narrowed rather than
 * taking the whole type so the fold states exactly what it depends on — and so
 * a test can build one without inventing a value, a wallet and a sector that
 * have nothing to do with how the holding was priced.
 */
export type MarkedHolding = Pick<
  ReportHolding,
  | 'assetId'
  | 'institutionId'
  | 'estimated'
  | 'basis'
  | 'carriedForward'
  | 'priceDate'
  | 'needsAttention'
>;

// ---------------------------------------------------------------------------
// The assembled summary
// ---------------------------------------------------------------------------

export interface DashboardSummary {
  readonly portfolio: DashboardPortfolio;
  /** #233 — the Proventos card. A fact about income, not holdings, so outside `portfolio`. */
  readonly earnings: DashboardEarnings;
  readonly freshness: DashboardFreshness;
  readonly reconciliation: DashboardReconciliation;
  /** At most `ATTENTION_QUEUE_LIMIT` items — see `attentionQueue`. */
  readonly attention: readonly AttentionItem[];
  /**
   * How many items there are in all, so the screen can say what it is **not**
   * showing rather than silently truncating. A queue that hides work without
   * admitting it is worse than a long one.
   */
  readonly attentionTotal: number;
}

/**
 * How many **purchases awaiting allocation** the dashboard shows before
 * deferring to `/wallets`. Data-quality gates are never capped: see
 * `attentionQueue` for why.
 *
 * **A cap is necessary here and nowhere else**, because the ordinary first-week
 * state produces one item per held asset: a user who has imported a full
 * extract and not yet created a wallet has every holding awaiting allocation.
 * At BR-016-01's reference scale that is a hundred rows under the headline,
 * which turns "is there anything for me to do?" into a holdings list and pushes
 * the reconciliation status off the first screenful. The nightly budget cannot
 * see it, because it measures the loader rather than the render.
 *
 * Five, because the queue's job on this screen is to answer *whether* there is
 * work and of *what kind* — `/wallets` is where it is done, and it shows the
 * whole list with the forms to resolve each one.
 */
export const ATTENTION_QUEUE_LIMIT = 5;

export interface DashboardSummaryInput {
  /**
   * `runReportQuery` at **portfolio** scope, run by the loader. Passing the
   * whole result rather than a pre-extracted total is what keeps this screen's
   * headline the report's own figure instead of a number that merely ought to
   * match it.
   */
  readonly query: ReportQueryResult;
  readonly quotedAt: Date | null;
  readonly updateEveryMinutes: number;
  readonly officialCloseAt?: BusinessDate | null;
  readonly lastImportAt: BusinessDate | null;
  /** The first date this tenant has a valuation snapshot for; `null` before any. */
  readonly earliestSnapshot: BusinessDate | null;
  /**
   * #233 — `findSnapshotBefore(dashboardMonths(today).current.from)`: the last
   * close of the previous month, or `null` before the first one.
   */
  readonly monthEnd: DailyValuationSnapshot | null;
  /**
   * #233 — `listEarningsReceived` over `dashboardMonths(today)`'s two
   * windows: the Earnings report's own rows, folded by its own
   * `totalReceived`. At portfolio scope the report's attributed slices sum
   * back to these payments (`earnings/report.ts`), so neither the allocation
   * history nor a leilão's held basis is needed.
   */
  readonly earnings: {
    readonly current: readonly ReceivedEarning[];
    readonly previous: readonly ReceivedEarning[];
  };
  /**
   * BR-020-26 — whether the position cache holds a row for this tenant at all,
   * **including one closed to zero**. The trace a manual-entry user leaves after
   * selling everything, and the reason the onboarding empty state is not keyed
   * on imports alone. SPEC-007's cache, never the ledger (BR-016-05).
   */
  readonly hasEverHeldAnything: boolean;
  readonly thresholdDays: number;
  /** `Clock.today()`, passed in and never read ambiently (AR-03, AR-29). */
  readonly today: BusinessDate;
  readonly reconciliation: ReconciliationSource | null;
  readonly pending: readonly PendingAllocation[];
  /**
   * SPEC-022 BR-022-35 (#215) — the outstanding rows of committed batches,
   * each with its re-reading by the current parser. The queue groups them and
   * `attentionResolutionOf` says what resolves each; the loader only reads.
   */
  readonly importRows: readonly NeedsAttentionRow[];
  /**
   * SPEC-020 BR-020-16/19 — held fixed-income contracts with no readable
   * indexer or rate. `core/onboarding`'s own read (BR-020-07's query), passed
   * in rather than re-derived here, for the same reason `importRows` and
   * `pending` are: this module assembles a queue, it does not compute one.
   */
  readonly contractsMissingRate: readonly ContractMissingRate[];
  /** Asset code and name for the queue's labels, keyed by id. */
  readonly assetLabels: ReadonlyMap<AssetId, AssetLabel>;
}

/**
 * BR-010-12's queue, assembled.
 *
 * **Outstanding import rows and unpriced fixed-income contracts lead, in that
 * order, and the order is an argument rather than a preference.** Both make
 * the figures directly above the queue wrong: a row left `unclassified` or
 * `invalid` is stored and inert everywhere else (SPEC-006 DL-006-06), excluded
 * from the replay that produced the positions — in a direction nobody can
 * know, since it is precisely the row that could not be read — and a contract
 * with no readable rate cannot be accrued (SPEC-009 BR-009-13) and sits at
 * cost instead (SPEC-020 BR-020-19). A holding awaiting allocation is already
 * inside that total and is only missing a filing decision — nothing on the
 * screen is wrong because of it. So the two kinds that change the numbers are
 * listed before the kind that does not; between the two, import rows lead
 * because they are what SPEC-005 already surfaced first, on
 * `/import/[batchId]`.
 *
 * A batch with no outstanding row has no item, never a "0 linhas" one: an
 * empty queue must be able to mean "nothing to do", and a row saying there is
 * nothing to do in it is the same noise the queue exists to remove.
 *
 * **Only pending allocations are capped.** The cap exists for the first-week
 * flood of one allocation per holding, and its overflow link goes to
 * `/wallets`, which is where those are resolved. A gate hidden behind that link
 * would be a gate with no route to the one screen that resolves it (SPEC-020
 * BR-020-18) — `/wallets` cannot supply a rate or classify a row. Gates are few
 * by nature (one per batch, one per unreadable contract), so all of them are
 * listed and the allocations fill whatever room is left. `total` stays the
 * honest count.
 */
function attentionQueue(input: DashboardSummaryInput): {
  readonly items: readonly AttentionItem[];
  readonly total: number;
} {
  const gates: AttentionItem[] = [];

  gates.push(...importRowItems(input.importRows));

  for (const contract of input.contractsMissingRate) {
    // The contract's own code, not `assetLabels`: an asset with no position
    // yet is not in the holding set the labels come from.
    gates.push({
      kind: 'fixed_income_rate',
      assetId: contract.assetId,
      assetCode: contract.assetCode,
      held: contract.held,
    });
  }

  const pending: AttentionItem[] = input.pending.map((item) => ({
    kind: 'pending_allocation',
    assetId: item.assetId,
    assetCode: input.assetLabels.get(item.assetId)?.code ?? null,
    quantity: item.unassignedQuantity,
    reason: item.reason,
  }));

  const room = Math.max(ATTENTION_QUEUE_LIMIT - gates.length, 0);
  return {
    items: [...gates, ...pending.slice(0, room)],
    total: gates.length + pending.length,
  };
}

/**
 * SPEC-022 BR-022-35 (#215) — outstanding rows as queue items: one per batch
 * and resolution, batches in the order read, resolutions in
 * `ATTENTION_RESOLUTIONS` order — a re-import first, because it is the one the
 * user can settle without a decision.
 *
 * Grouped rather than one item per row: a single early Movimentação left
 * 1.214 rows needing attention (DL-005-09), and the queue's job is to say what
 * kind of work is waiting and where. The batch screen lists every row.
 */
function importRowItems(rows: readonly NeedsAttentionRow[]): AttentionItem[] {
  const byBatch = new Map<
    ImportBatchId,
    Map<AttentionResolution, Map<string, { assetCode: string; movement: string; count: number }>>
  >();
  for (const { row, current, storedCopyUserModified } of rows) {
    const resolution = attentionResolutionOf(row, current, storedCopyUserModified);
    const movement = row.record.kind === 'transaction' ? row.record.b3Type : '';
    const groups = byBatch.get(row.batchId) ?? new Map();
    const movements = groups.get(resolution) ?? new Map();
    // A tab cannot occur in either string, so the key is unambiguous — and,
    // sorting below every printable character, orders by asset code first.
    const key = `${row.record.assetCode}\t${movement}`;
    const entry = movements.get(key) ?? { assetCode: row.record.assetCode, movement, count: 0 };
    movements.set(key, { ...entry, count: entry.count + 1 });
    groups.set(resolution, movements);
    byBatch.set(row.batchId, groups);
  }

  const items: AttentionItem[] = [];
  for (const [batchId, groups] of byBatch) {
    for (const resolution of ATTENTION_RESOLUTIONS) {
      const movements = groups.get(resolution);
      if (movements === undefined) continue;
      // Code-unit order, so it cannot change with the server's locale. Keys
      // are unique, so no two compare equal.
      const sorted = [...movements].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, entry]) => entry);
      items.push({
        kind: 'import_rows',
        batchId,
        resolution,
        count: sorted.reduce((sum, entry) => sum + entry.count, 0),
        movements: sorted,
      });
    }
  }
  return items;
}

/**
 * BR-020-27 / BR-011-16 — the figure, or the honest absence of one.
 *
 * `query.empty` is SPEC-011's own `isEmptyScope`: the scope holds nothing. It
 * is the right test rather than `value.isZero()`, because a portfolio *can*
 * hold positions that currently price to zero, and those are a figure — an
 * empty state would be a false claim in the other direction.
 *
 * **`hasHistory` is not "has imported", and the difference is BR-020-26.** That
 * rule exists because assets outside B3 custody have to be entered by hand, and
 * `/transactions/new` is how. A user who typed their whole ledger and has since
 * closed every position has no import and no holding — and telling *them* that
 * their *patrimônio* "aparece depois da primeira importação", with a button
 * offering to start one, denies years of their own data back to them. So three
 * signals count as history, none of which is the ledger (BR-016-05): a
 * committed import, any valuation snapshot ever written, or any row in the
 * position cache — including one closed to zero, which is precisely the trace
 * this case leaves.
 */
function portfolioOf(input: DashboardSummaryInput): DashboardPortfolio {
  if (!input.query.empty) {
    return {
      kind: 'valued',
      value: input.query.report.total.value,
      markers: valuationMarkers(input.query.report.groups.flatMap((group) => group.holdings)),
      costBasis: input.query.report.total.costBasis,
      costEstimated: input.query.report.total.costEstimated,
      result: unrealizedResult(input.query.report.total),
      sinceMonthEnd: valueSinceMonthEnd(input.query.report.total.value, input.monthEnd),
    };
  }
  const hasHistory =
    input.lastImportAt !== null || input.earliestSnapshot !== null || input.hasEverHeldAnything;
  return hasHistory ? { kind: 'no_holdings' } : { kind: 'onboarding' };
}

/**
 * The ratio is `yearOverYear`'s, SPEC-014's "current against previous", so a
 * non-positive base is `null` here for the same reason it is there.
 */
function valueSinceMonthEnd(
  value: Money,
  monthEnd: DailyValuationSnapshot | null,
): ValueSinceMonthEnd {
  if (monthEnd === null) return { kind: 'none' };
  return {
    kind: 'available',
    asOf: monthEnd.date,
    change: value.minus(monthEnd.totalValue),
    ratio: yearOverYear(value, monthEnd.totalValue).change,
  };
}

/**
 * "Before the first *provento*" is read without another query: nothing this
 * month, nothing last month, and nothing in the month-end snapshot's running
 * `earningsToDate` (SPEC-009) — which holds every *provento* up to that close.
 */
function earningsOf(input: DashboardSummaryInput): DashboardEarnings {
  const months = dashboardMonths(input.today);
  const { current, previous } = input.earnings;
  const everReceived =
    current.length > 0 ||
    previous.length > 0 ||
    (input.monthEnd?.earningsToDate.isPositive() ?? false);
  if (!everReceived) return { kind: 'none_yet', ...months.current };

  const growth = yearOverYear(totalReceived(current), totalReceived(previous));
  return {
    kind: 'received',
    ...months.current,
    amount: growth.current,
    previousMonth: months.previous.month,
    change: growth.current.minus(growth.previous),
    ratio: growth.change,
  };
}

export function buildDashboardSummary(input: DashboardSummaryInput): DashboardSummary {
  const attention = attentionQueue(input);

  return {
    portfolio: portfolioOf(input),
    earnings: earningsOf(input),
    freshness: {
      valuationAsOf: input.query.asOf,
      quotedAt: input.quotedAt,
      updateEveryMinutes: input.updateEveryMinutes,
      providerDelayMinutes: PROVIDER_DELAY_MINUTES,
      officialCloseAt: input.officialCloseAt ?? null,
      lastImportAt: input.lastImportAt,
      daysSinceImport: daysSinceImport(input.lastImportAt, input.today),
      thresholdDays: input.thresholdDays,
      stale: isImportStale({
        lastImportAt: input.lastImportAt,
        today: input.today,
        thresholdDays: input.thresholdDays,
      }),
    },
    reconciliation: reconciliationStatus(input.reconciliation),
    attention: attention.items,
    attentionTotal: attention.total,
  };
}

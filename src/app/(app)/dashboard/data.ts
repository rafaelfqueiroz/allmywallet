import { officialCloseIsNewerThanQuote } from '@/core/quotes/price-tier';
import { resolveIntradayTiming } from '@/adapters/quotes/intraday-freshness';
import { resolveConfig } from '@/config/resolve';
import { SystemClock, type Clock } from '@/core/shared/clock';
import type { AssetId, UserId } from '@/core/shared/ids';
import { runReportQuery } from '@/core/reporting/base-query';
import { listPendingAllocations } from '@/core/wallets/pending';
import {
  buildDashboardSummary,
  dashboardMonths,
  type AssetLabel,
  type DashboardSummary,
  type ReconciliationSource,
} from '@/core/dashboard/summary';
import { DrizzleImportBatchRepository } from '@/adapters/db/import-batch-repository';
import { DrizzleImportRowRepository } from '@/adapters/db/import-row-repository';
import { DrizzleOnboardingFactsRepository } from '@/adapters/db/onboarding-repository';
import { XlsxImportRowRereader } from '@/adapters/ingestion/stored-row-rereader';
import { DrizzleReportDataPort } from '@/app/(app)/reports/data';
import { buildWalletDeps } from '@/app/(app)/wallets/composition';
import { db } from '@/db/client';
import { withTenant } from '@/db/tenant';
import type { ImportBatch } from '@/core/ingestion/ports';

/**
 * #98 — everything the dashboard needs, in **one** tenant transaction (AR-11).
 *
 * AR-31: the page is a Server Component and calls this, never `db`.
 *
 * **One transaction is not a formality on this screen.** The dashboard puts a
 * portfolio total, a reconciliation verdict and a work queue side by side, and
 * each of the three is a claim about the *same* moment. Sourcing them from
 * three database snapshots is how a screen ends up saying "reconciled" beside a
 * total computed from positions that a commit changed half a millisecond later
 * — internally inconsistent for one request in a thousand, and the hardest kind
 * of report bug to believe. `loadPatrimonio` states the same reasoning.
 *
 * It is also load-bearing for correctness rather than only for consistency:
 * both config reads below hit `config_overrides`, whose RLS policy casts
 * `current_setting('app.user_id')` to uuid. Outside `withTenant` that setting
 * is the empty string and the policy raises 22P02, taking the page down rather
 * than failing closed (SPEC-012's loader learned this the expensive way).
 *
 * **The ports are wired by hand here rather than through
 * `buildIngestionDeps`.** That builder constructs seven repositories, two of
 * which reach the ledger — and the one thing this screen must be structurally
 * incapable of is replaying transactions (SPEC-016 BR-016-05, BR-016-07a).
 * Constructing only the two repositories the dashboard reads makes that a
 * property of the wiring rather than of a scan that happens to pass.
 */

export interface DashboardData {
  readonly summary: DashboardSummary;
}

/**
 * The most recent committed batch that actually carries a reconciliation
 * report (BR-005-26).
 *
 * Only a `b3_posicao` import produces one — a Movimentação or Negociação
 * commit has no B3 position statement to compare the ledger against — so the
 * newest *committed* batch is very often not the newest *reconciled* one. This
 * picks the newest of those that reconciled, which is the last time the
 * question "does my ledger agree with B3" was actually answered.
 */
export function latestReconciliation(batches: readonly ImportBatch[]): ReconciliationSource | null {
  let latest: ImportBatch | null = null;
  for (const batch of batches) {
    if (batch.reconciliation === null || batch.committedAt === null) continue;
    if (latest === null || batch.committedAt > (latest.committedAt as Date)) latest = batch;
  }
  // Non-null assertion avoided: the loop only ever assigns a batch whose
  // `reconciliation` it has already proven non-null, but the compiler cannot
  // carry that across the assignment, so it is re-checked rather than asserted.
  return latest === null || latest.reconciliation === null
    ? null
    : { batchId: latest.id, report: latest.reconciliation };
}

/**
 * `clock` is a parameter for the reason AR-03 makes `Clock` a port at all:
 * every figure on this screen is resolved *as of a date*, and an integration
 * test that cannot pin that date can only assert against whatever day it
 * happens to run on — which means seeding a close for "today" and hoping the
 * date does not roll over mid-run. The page passes nothing and gets the system
 * clock.
 */
export async function loadDashboard(
  userId: UserId,
  clock: Clock = new SystemClock(),
): Promise<DashboardData> {
  const today = clock.today();
  const months = dashboardMonths(today);

  return withTenant(
    userId,
    async (tx) => {
      /*
       * The clock is passed through, not defaulted. `DrizzleReportDataPort` uses
       * it to decide `mode = 'current' | 'historical'` when valuing holdings
       * (BR-009-02: an intraday quote may only ever price today), so a port left
       * on its own `SystemClock` would value "today" against yesterday's close
       * on any test that pins a past date — and every suite here would exercise
       * a path production never takes.
       */
      const port = new DrizzleReportDataPort(tx, userId, clock);
      const batches = new DrizzleImportBatchRepository(tx, userId);
      const rows = new DrizzleImportRowRepository(tx, userId);
      const onboardingFacts = new DrizzleOnboardingFactsRepository(tx);
      const walletDeps = buildWalletDeps(tx, userId);

      const [
        committed,
        outstanding,
        lastImportAt,
        earliestSnapshot,
        hasEverHeldAnything,
        timing,
        thresholdDays,
        onboarding,
        monthEnd,
        currentEarnings,
        previousEarnings,
      ] = await Promise.all([
        batches.listCommitted(),
        rows.listNeedsAttention(),
        port.lastImportAt(),
        port.earliestSnapshotDate(),
        // BR-020-26 — see `hasAnyPosition`. A closed position counts.
        port.hasAnyPosition(),
        // SPEC-008 BR-008-04/22 — the tier the screen states: how often an
        // intraday-set quote is refreshed, derived as the poller derives it.
        resolveIntradayTiming(tx, userId),
        // BR-005-28 — a **user**-level key, so a quarterly importer's own
        // setting wins over the deployment default here exactly as it does on
        // `/import` and in the reminder job.
        resolveConfig('import.staleness_days', { db: tx, userId }),
        // SPEC-020 BR-020-16/19 — counts only (no ledger replay), same as
        // every other read on this screen.
        onboardingFacts.readFacts(),
        // #233 — the Patrimônio card's "vs. 30/09": SPEC-013 BR-013-02's
        // opening snapshot for a period starting on the first of the month.
        port.findSnapshotBefore(months.current.from),
        // #233 — the Proventos card: SPEC-014's own rows, one calendar month
        // each. `listEarningsReceived`, not `listEarnings`: the latter replays
        // an asset's ledger for a leilão's wallet-split basis, which a
        // portfolio total never uses (BR-016-05/07a).
        port.listEarningsReceived(months.current.from, months.current.to),
        port.listEarningsReceived(months.previous.from, months.previous.to),
      ]);

      /**
       * BR-013-12 — the headline is the **report's** figure, obtained by
       * running the report's own query rather than by computing a total that
       * ought to match it. A single-day custom period is the smallest range
       * that yields it: `asOfFor` resolves to today, the holding set is valued
       * at today, and `listSnapshots` reads at most one row instead of a year
       * of them. The period never reaches the screen — the dashboard answers
       * "what do I have now", not "over what window".
       */
      const query = await runReportQuery(
        port,
        {
          period: { kind: 'custom', from: today, to: today },
          scope: { kind: 'portfolio' },
          // No grouping is rendered; `asset_class` is the portfolio default and
          // the only one that costs no extra query (`runReportQuery` looks up
          // wallets or institutions only when grouped by them).
          grouping: 'asset_class',
          today,
        },
        earliestSnapshot,
      );

      if (!query.ok) {
        // `runReportQuery` fails on an invalid period or a missing wallet.
        // Neither is reachable from here: the period is a single day built from
        // the clock, and the scope is the portfolio. A thrown fault is the
        // honest treatment of an unreachable branch (AR-36 covers *expected*
        // outcomes, and this is not one).
        throw new Error(`dashboard query failed: ${query.error.code}`);
      }

      const holdings = query.value.report.groups.flatMap((group) => group.holdings);
      const assetLabels = new Map<AssetId, AssetLabel>(
        holdings.map((holding) => [
          holding.assetId,
          { code: holding.assetCode, name: holding.assetName },
        ]),
      );

      // SPEC-022 BR-022-35 (#215): each row as the parser this build ships
      // reads it, so the queue can say whether a re-import now settles it.
      const rereader = new XlsxImportRowRereader();
      const importRows = outstanding.map((item) => ({
        ...item,
        current: rereader.reread(item.source, item.row.raw) ?? item.row.record,
      }));

      const [pending, quotedAt, latestClose] = await Promise.all([
        listPendingAllocations(walletDeps, userId),
        port.latestQuoteAt([...assetLabels.keys()]),
        port.latestOfficialCloseDate([...assetLabels.keys()]),
      ]);

      return {
        summary: buildDashboardSummary({
          query: query.value,
          quotedAt,
          updateEveryMinutes: timing.spacingMinutes,
          officialCloseAt: officialCloseIsNewerThanQuote(quotedAt, latestClose)
            ? latestClose
            : null,
          lastImportAt,
          earliestSnapshot,
          monthEnd,
          earnings: { current: currentEarnings, previous: previousEarnings },
          hasEverHeldAnything,
          thresholdDays: thresholdDays.value,
          today,
          reconciliation: latestReconciliation(committed),
          pending,
          importRows,
          contractsMissingRate: onboarding.contractsMissingRate,
          assetLabels,
        }),
      };
    },
    db,
  );
}

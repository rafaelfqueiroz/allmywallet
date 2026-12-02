import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { SystemClock, businessDateInSaoPaulo, BusinessDate, type Clock } from '@/core/shared/clock';
import { AssetId, InstitutionId, WalletId, type UserId } from '@/core/shared/ids';
import { Money, Quantity, sumQuantity } from '@/core/shared/money';
import type { Transaction } from '@/core/ledger/transaction';
import { loadAmortizationTerms } from '@/core/positions/amortization';
import { replayPositions } from '@/core/positions/replay';
import { DrizzleTransactionRepository } from '@/adapters/db/transaction-repository';
import { EARNING_TYPES } from '@/core/reporting/ports';
import type {
  AllocationEvent,
  AssetDescriptor,
  EarningRecord,
  EarningType,
  ReceivedEarning,
  DailyValuationSnapshot,
  ReportAllocation,
  ReportDataPort,
  ReportInstitution,
  ReportPosition,
  ReportWallet,
} from '@/core/reporting/ports';
import {
  deserializeAssetClassBreakdown,
  loadValuationContextForAssets,
  type SnapshotDependencies,
} from '@/core/valuation/snapshot';
import { valueHoldingsAt, type Holding } from '@/core/valuation/holdings';
import { B3TradingCalendar } from '@/adapters/calendar/b3-calendar';
import { DrizzleAssetCatalogRepository } from '@/adapters/db/asset-catalog-repository';
import { DrizzleFixedIncomeContractRepository } from '@/adapters/db/fixed-income-contract-repository';
import { DrizzleIndexSeriesRepository } from '@/adapters/db/index-series-repository';
import { DrizzleQuoteRepository } from '@/adapters/db/quote-repository';
import { listCloseGapDatesForTenant } from '@/adapters/db/close-gap-repository';
import type { AssetClass } from '@/core/quotes/ports';
import { db } from '@/db/client';
import { assets, institutions } from '@/db/schema/assets';
import { latestQuotes, priceQuotes } from '@/db/schema/market';
import { officialCloseIsShown } from '@/core/quotes/price-tier';
import { positions } from '@/db/schema/positions';
import { importBatches, transactions } from '@/db/schema/transactions';
import { dailyValuationSnapshots } from '@/db/schema/valuation';
import { walletAllocationEvents, walletAllocations, wallets } from '@/db/schema/wallets';
import { withTenant, type Tx } from '@/db/tenant';

/**
 * SPEC-011 — the Drizzle adapter behind `ReportDataPort` (AR-02).
 *
 * **BR-011-13 / TS-32: every read here is against a derived cache or shared
 * reference data.** `positions` (SPEC-007's cache), `wallet_allocations`,
 * `daily_valuation_snapshots` (SPEC-009's cache), `assets` and `institutions`.
 * The `transactions` table is not imported and not queried — a report answers
 * from what has already been computed, never by replaying five years of ledger
 * per request (DL-011-07).
 *
 * AR-11: the tenant-scoped reads all run inside one `withTenant` transaction,
 * so RLS has its context set exactly once and the whole page renders from a
 * single consistent view of the tenant's data.
 */

/**
 * SPEC-009 valuation, driven from SPEC-007's `positions` cache.
 *
 * **This is the seam that used to report cost basis as market value.** Until
 * the valuation read model was reachable for an arbitrary as-of date, this
 * function returned `total_cost` as `value` and flagged every row an estimate.
 * The time series on the same page was already snapshot-backed, so a portfolio
 * chart moving with the market sat next to a holdings table that never moved —
 * and SPEC-015's Composition report, which is *entirely* current market value,
 * would have been built on it.
 *
 * It now runs the real thing: `valueHoldingsAt` (core/valuation/holdings.ts),
 * the same function the snapshot builder uses, so a holdings table and the
 * chart above it cannot disagree about what a position is worth.
 *
 * **No ledger is read.** Quantities and average costs come from the positions
 * cache, prices from `price_quotes`/`latest_quotes`, contracts from
 * `fixed_income_contracts`, index series from `index_series` — all derived or
 * reference data, which is exactly what DL-011-07 and TS-32 require of a
 * report.
 */
function valuationDeps(tx: Tx, userId: UserId): Omit<SnapshotDependencies, 'snapshots'> {
  return {
    calendar: new B3TradingCalendar(),
    // AR-15: `assets`, `price_quotes` and `index_series` are shared reference
    // data with no tenant column, so they take the pooled `db` rather than the
    // tenant transaction.
    assets: new DrizzleAssetCatalogRepository(db),
    prices: new DrizzleQuoteRepository(db),
    indexSeries: new DrizzleIndexSeriesRepository(db),
    // `fixed_income_contracts` *is* tenant-scoped and FORCEd, so it must run
    // inside the report's own transaction (AR-11) — not the sibling
    // `DrizzleFixedIncomeContractReader`, which opens a second `withTenant`
    // per lookup and would read the tenant's contracts from a different
    // database snapshot than every other figure on the page.
    contracts: new DrizzleFixedIncomeContractRepository(tx, userId),
  };
}

export class DrizzleReportDataPort implements ReportDataPort {
  constructor(
    private readonly tx: Tx,
    private readonly userId: UserId,
    private readonly clock: Clock = new SystemClock(),
  ) {}

  /**
   * SPEC-021 BR-021-31 — the dates in `[from, to]` whose market close for one
   * of this tenant's assets could not be recovered, for the Patrimônio chart
   * to mark. Reads `price_quote_gaps` (shared) against `positions` (a derived
   * cache) — never the ledger, per BR-011-13 above. Not part of
   * `ReportDataPort`: only the chart needs it, and no report figure depends
   * on it.
   */
  async listCloseGapDates(from: BusinessDate, to: BusinessDate): Promise<readonly BusinessDate[]> {
    return listCloseGapDatesForTenant(this.tx, from, to);
  }

  async listValuedPositions(asOf: BusinessDate): Promise<readonly ReportPosition[]> {
    const rows = await this.tx
      .select({
        assetId: positions.assetId,
        institutionId: positions.institutionId,
        quantity: positions.quantity,
        averageCost: positions.averageCost,
        // SPEC-007 BR-007-06 (amended 2026-09-21) / DL-007-12 — read
        // alongside the average it qualifies, and carried through unchanged:
        // `valueHoldingsAt` prices a position, it does not decide whether the
        // cost behind that price is an estimate.
        costEstimated: positions.costEstimated,
      })
      .from(positions)
      // A position closed to zero is worth nothing, carries no price, and
      // would render as a zero row in every group.
      .where(sql`${positions.quantity} > 0`);
    if (rows.length === 0) return [];

    // BR-007-08: one row per (asset, institution), and they stay separate —
    // the report groups by institution, and `valueHoldingsAt` is additive, so
    // valuing the parts gives the same total as valuing the whole (TS-12).
    const holdings: Holding[] = rows.map((row) => ({
      assetId: AssetId.of(row.assetId),
      quantity: Quantity.fromString(String(row.quantity)),
      averageCost: Money.fromString(String(row.averageCost)),
    }));

    const context = await loadValuationContextForAssets(
      valuationDeps(this.tx, this.userId),
      holdings.map((holding) => holding.assetId),
      // One date, not a range: a holdings table states what things are worth
      // *now*, and the anchor lookup inside the loader is what carries a close
      // forward across a weekend or a holiday (BR-009-03).
      asOf,
      asOf,
    );

    // BR-009-02's guard rail: an intraday quote may only ever price today.
    // Asking for a past date must use that date's close, or a report of last
    // month would quietly move every time the market ticked.
    const mode = asOf === this.clock.today() ? 'current' : 'historical';

    const valued = valueHoldingsAt(context, holdings, asOf, mode);
    if (!valued.ok) {
      // ASSET_NOT_FOUND is the only failure, and a foreign key makes it
      // unreachable in production. Throwing beats rendering a report with a
      // silently missing holding — see ValuationErrorCode's own note on why
      // this is an error rather than a fallback.
      throw new Error(`report valuation failed: ${valued.error.code}`);
    }

    // `valueHoldingsAt` skips zero-quantity holdings; the SQL filter above
    // means there are none, so the two arrays correspond one to one. Asserted
    // rather than assumed, because the institution column is carried across by
    // position and a silent shift would attribute holdings to the wrong broker.
    if (valued.value.length !== rows.length) {
      throw new Error(
        `report valuation returned ${valued.value.length} of ${rows.length} holdings`,
      );
    }

    return valued.value.map((position, index) => {
      const institutionId = rows[index]?.institutionId ?? null;
      return {
        assetId: position.assetId,
        institutionId: institutionId === null ? null : InstitutionId.of(institutionId),
        quantity: position.quantity,
        value: position.value,
        costBasis: position.costBasis,
        // BR-011-15 / BR-009-11: `true` means *computed* — accrued bank paper,
        // or a position that fell back to cost because nothing could price it.
        // No longer true of every row, which is what made the badge meaningless.
        estimated: position.estimated,
        // SPEC-009 AC-3/AC-9/AC-11. `valueHoldingsAt` has computed all four
        // since the engine was written; this mapping used to drop them, so
        // three acceptance criteria had nothing to render from.
        carriedForward: position.carriedForward,
        priceDate: position.priceDate,
        needsAttention: position.needsAttention,
        basis: position.basis,
        // SPEC-007 BR-007-06 / DL-007-12 — read straight off the position
        // cache row at the same index, not from `valueHoldingsAt`: it is a
        // fact about the cost SPEC-007 already decided, not something a
        // valuation computes.
        costEstimated: rows[index]?.costEstimated ?? false,
      };
    });
  }

  async listAllocations(): Promise<readonly ReportAllocation[]> {
    const rows = await this.tx
      .select({
        walletId: walletAllocations.walletId,
        assetId: walletAllocations.assetId,
        quantity: walletAllocations.quantity,
      })
      .from(walletAllocations);
    return rows.map((row) => ({
      walletId: WalletId.of(row.walletId),
      assetId: AssetId.of(row.assetId),
      quantity: Quantity.fromString(String(row.quantity)),
    }));
  }

  async listWallets(): Promise<readonly ReportWallet[]> {
    const rows = await this.tx
      .select({ id: wallets.id, name: wallets.name })
      .from(wallets)
      .orderBy(asc(wallets.name));
    return rows.map((row) => ({ walletId: WalletId.of(row.id), name: row.name }));
  }

  async findWallet(walletId: WalletId): Promise<ReportWallet | null> {
    const rows = await this.tx
      .select({ id: wallets.id, name: wallets.name })
      .from(wallets)
      .where(eq(wallets.id, walletId));
    const row = rows[0];
    return row === undefined ? null : { walletId: WalletId.of(row.id), name: row.name };
  }

  /** AR-15: `institutions` is shared reference data — no tenant scope needed. */
  async listInstitutions(): Promise<readonly ReportInstitution[]> {
    const rows = await db
      .select({ id: institutions.id, name: institutions.name })
      .from(institutions);
    return rows.map((row) => ({
      institutionId: InstitutionId.of(row.id),
      name: row.name,
    }));
  }

  /** AR-15: `assets` is shared reference data. */
  async describeAssets(assetIds: readonly AssetId[]): Promise<readonly AssetDescriptor[]> {
    if (assetIds.length === 0) return [];
    const rows = await db
      .select({
        id: assets.id,
        code: assets.code,
        name: assets.name,
        assetClass: assets.assetClass,
      })
      .from(assets)
      .where(inArray(assets.id, [...assetIds]));
    return rows.map((row) => ({
      assetId: AssetId.of(row.id),
      code: row.code,
      name: row.name,
      assetClass: row.assetClass as AssetClass,
      // BR-011-10: the catalog has no sector column — sourcing sector data is
      // PRD open question Q5, listed Out of Scope on SPEC-015. Null flows
      // through the same "Not classified" path fixed income does, so the
      // sector view still reconciles with every other view. When the column
      // lands, only this line changes.
      sector: null,
    }));
  }

  async listSnapshots(
    from: BusinessDate,
    to: BusinessDate,
  ): Promise<readonly DailyValuationSnapshot[]> {
    const rows = await this.tx
      .select()
      .from(dailyValuationSnapshots)
      .where(
        and(
          sql`${dailyValuationSnapshots.date} >= ${from}`,
          sql`${dailyValuationSnapshots.date} <= ${to}`,
        ),
      )
      .orderBy(asc(dailyValuationSnapshots.date));

    return rows.map((row) => ({
      date: row.date as BusinessDate,
      totalValue: Money.fromString(String(row.totalValue)),
      netContributions: Money.fromString(String(row.netContributions)),
      // AR-69: NULL is a row written before `market_flows` existed — it reads
      // as `net_contributions`.
      marketFlows: Money.fromString(String(row.marketFlows ?? row.netContributions)),
      earningsToDate: Money.fromString(String(row.earningsToDate)),
      byAssetClass: deserializeAssetClassBreakdown(row.byAssetClass),
      hasEstimates: row.hasEstimates,
    }));
  }

  /**
   * SPEC-014 BR-014-01/08/11 — the proventos paid inside the period.
   *
   * A filtered index scan over four transaction types in a date range, not the
   * five-year replay DL-011-07 forbids: `transactions_user_id_trade_date_idx`
   * covers it, and the result is a few hundred rows for a real portfolio.
   * There is no snapshot to read instead — `earnings_to_date` is one
   * cumulative number with no type, no asset and no month in it.
   *
   * BR-014-11: `active` only. An `unclassified` row is stored and inert
   * everywhere else (DL-006-06) and must not reach an income total either;
   * classifying one is what makes it count.
   *
   * `trade_date` **is** the pay date for a provento: the B3 Movimentação
   * extract dates each row by when the money moved, which is what BR-014-08
   * and DL-014-04 ask for and what matches the user's bank statement.
   */
  async listEarnings(from: BusinessDate, to: BusinessDate): Promise<readonly EarningRecord[]> {
    const received = await this.listEarningsReceived(from, to);

    // No leilão in the window reads nothing more: the repository returns
    // before querying for an empty asset list.
    const heldOn = await this.heldOnPayDate(
      received.filter((row) => row.type === 'leilao_fracoes').map((row) => row.assetId),
      to,
    );

    return received.map((earning): EarningRecord =>
      earning.type === 'leilao_fracoes'
        ? { ...earning, type: earning.type, heldQuantity: heldOn(earning.assetId, earning.payDate) }
        : { ...earning, type: earning.type },
    );
  }

  /**
   * #233 review — `listEarnings`' rows without the leilão held basis, for a
   * portfolio-scope total (see the port). One index scan; never a replay.
   */
  async listEarningsReceived(
    from: BusinessDate,
    to: BusinessDate,
  ): Promise<readonly ReceivedEarning[]> {
    const rows = await this.tx
      .select({
        assetId: transactions.assetId,
        institutionId: transactions.institutionId,
        type: transactions.type,
        tradeDate: transactions.tradeDate,
        totalValue: transactions.totalValue,
        quantity: transactions.quantity,
      })
      .from(transactions)
      .where(
        and(
          inArray(transactions.type, [...EARNING_TYPES]),
          eq(transactions.status, 'active'),
          sql`${transactions.tradeDate} >= ${from}`,
          sql`${transactions.tradeDate} <= ${to}`,
        ),
      )
      .orderBy(asc(transactions.tradeDate));

    return rows.map((row): ReceivedEarning => ({
      assetId: AssetId.of(row.assetId),
      institutionId: row.institutionId === null ? null : InstitutionId.of(row.institutionId),
      type: row.type as EarningType,
      payDate: row.tradeDate as BusinessDate,
      amount: row.totalValue,
      quantity: row.quantity,
    }));
  }

  /**
   * SPEC-014 BR-014-12 (#113 review) — the quantity held of an asset, across
   * every institution, on a leilão de frações' pay date.
   *
   * A leilão row's quantity is the fraction B3 sold, so it cannot be the
   * basis the wallet split is taken over; the held position is. Nothing
   * stored holds a quantity as at a past date — `positions` is today's cache,
   * `daily_valuation_snapshots` has no asset dimension, and the allocation log
   * records wallets only — so it is replayed, through SPEC-007's own fold
   * (`replayPositions`, inclusive of the pay date so a same-day
   * `fracao_bonificacao` is already out), for the assets that paid a leilão
   * and no other. One ledger read per call; one fold per distinct
   * `(asset, pay date)`.
   *
   * A ledger that cannot be replayed throws rather than guessing a basis: the
   * position cache and every valuation would be wrong with it, and a wallet
   * split over an invented quantity is a wrong figure nobody could detect.
   */
  private async heldOnPayDate(
    assetIds: readonly AssetId[],
    upTo: BusinessDate,
  ): Promise<(assetId: AssetId, payDate: BusinessDate) => Quantity> {
    const repository = new DrizzleTransactionRepository(this.tx, this.userId);
    const ledger = await repository.listForAssetsUpTo([...new Set(assetIds)], upTo);
    // SPEC-007 BR-007-05c: an amortization in these ledgers replays only with
    // its asset's terms; without them the fold would fail and this throw.
    // Asked only when a leilão was paid, like the ledger read above.
    const amortization =
      assetIds.length === 0
        ? new Map()
        : await loadAmortizationTerms(repository, [...new Set(assetIds)]);
    const byAsset = new Map<AssetId, Transaction[]>();
    for (const transaction of ledger) {
      const rows = byAsset.get(transaction.assetId) ?? [];
      rows.push(transaction);
      byAsset.set(transaction.assetId, rows);
    }

    const memo = new Map<string, Quantity>();
    return (assetId, payDate) => {
      const key = `${assetId}|${payDate}`;
      const cached = memo.get(key);
      if (cached !== undefined) return cached;

      const replayed = replayPositions(byAsset.get(assetId) ?? [], { asOf: payDate, amortization });
      if (!replayed.ok) {
        throw new Error(
          `listEarnings: the ledger of asset ${assetId} does not replay to ${payDate} (${replayed.error.code})`,
        );
      }
      const held = sumQuantity(replayed.value.map((position) => position.state.quantity));
      memo.set(key, held);
      return held;
    };
  }

  /**
   * SPEC-014 BR-014-12 — the allocation history, oldest first.
   *
   * Everything up to the period's end rather than only inside it: a wallet
   * filled in 2023 and untouched since has no event *within* a 2026 period,
   * and reading only the window would report it as holding nothing. The fold
   * needs the last state at or before each pay date, which means carrying the
   * whole history forward.
   */
  async listAllocationEvents(upTo: BusinessDate): Promise<readonly AllocationEvent[]> {
    const rows = await this.tx
      .select({
        walletId: walletAllocationEvents.walletId,
        assetId: walletAllocationEvents.assetId,
        quantity: walletAllocationEvents.quantity,
        effectiveOn: walletAllocationEvents.effectiveOn,
      })
      .from(walletAllocationEvents)
      .where(sql`${walletAllocationEvents.effectiveOn} <= ${upTo}`)
      .orderBy(asc(walletAllocationEvents.effectiveOn), asc(walletAllocationEvents.createdAt));

    return rows.map((row) => ({
      walletId: WalletId.of(row.walletId),
      assetId: AssetId.of(row.assetId),
      quantity: row.quantity,
      effectiveOn: row.effectiveOn as BusinessDate,
    }));
  }

  /**
   * SPEC-013 — the snapshot immediately **preceding** a range.
   *
   * Growth "during March" is measured from February's close. Using March's own
   * first snapshot as the opening would silently discard the first day's
   * movement, which is the classic off-by-one in every period-return
   * implementation — and it fails quietly, because the number it produces is
   * still plausible.
   */
  async findSnapshotBefore(date: BusinessDate): Promise<DailyValuationSnapshot | null> {
    const rows = await this.tx
      .select()
      .from(dailyValuationSnapshots)
      .where(sql`${dailyValuationSnapshots.date} < ${date}`)
      .orderBy(desc(dailyValuationSnapshots.date))
      .limit(1);

    const row = rows[0];
    if (row === undefined) return null;
    return {
      date: row.date as BusinessDate,
      totalValue: Money.fromString(String(row.totalValue)),
      netContributions: Money.fromString(String(row.netContributions)),
      // AR-69: NULL is a row written before `market_flows` existed — it reads
      // as `net_contributions`.
      marketFlows: Money.fromString(String(row.marketFlows ?? row.netContributions)),
      earningsToDate: Money.fromString(String(row.earningsToDate)),
      byAssetClass: deserializeAssetClassBreakdown(row.byAssetClass),
      hasEstimates: row.hasEstimates,
    };
  }

  /**
   * SPEC-013 BR-013-13 / SPEC-005 BR-005-27 — when custody data was last
   * imported, as a business date.
   *
   * Only a **committed** batch counts. A staged-but-abandoned upload has
   * changed nothing about the portfolio, and reporting it as the last import
   * would tell the user their figures are fresher than they are — which is the
   * one thing this date exists to prevent.
   */
  async lastImportAt(): Promise<BusinessDate | null> {
    const rows = await this.tx
      .select({ committedAt: importBatches.committedAt })
      .from(importBatches)
      .where(sql`${importBatches.committedAt} IS NOT NULL`)
      .orderBy(desc(importBatches.committedAt))
      .limit(1);

    const committedAt = rows[0]?.committedAt;
    return committedAt === undefined || committedAt === null
      ? null
      : businessDateInSaoPaulo(committedAt);
  }

  /**
   * SPEC-008 BR-008-04 / SPEC-015 BR-015-13 — the freshest quote instant behind
   * a set of holdings. `null` when none of them is priced by a live quote,
   * which is the ordinary case for a fixed-income-only portfolio.
   *
   * **An instant, not a date.** BR-008-04 exists so the product never implies
   * real-time, and a ~30-minute delay is invisible at date resolution — a
   * figure stamped only "14/08" says nothing about whether it is half an hour
   * or eight hours behind the market.
   *
   * AR-15: `latest_quotes` is shared reference data with no tenant column, so
   * it takes the pooled handle. It is also **overwritten on every refresh**
   * (BR-008-10, it never becomes history), which is exactly why the newest row
   * across the scope is the right thing to show: it is the high-water mark of
   * how fresh anything on this screen can be.
   *
   * Kept off `ReportDataPort` deliberately, alongside `lastImportAt` and
   * `earliestSnapshotDate`: one report needs it, and widening the shared port
   * would oblige the other three — and every hand-written fake — to carry a
   * method they never call.
   */
  async latestQuoteAt(assetIds: readonly AssetId[]): Promise<Date | null> {
    if (assetIds.length === 0) return null;
    const quotes = await db
      .select({ assetId: latestQuotes.assetId, quotedAt: latestQuotes.quotedAt })
      .from(latestQuotes)
      .where(inArray(latestQuotes.assetId, [...assetIds]));
    const closes = await db
      .selectDistinctOn([priceQuotes.assetId], {
        assetId: priceQuotes.assetId,
        date: priceQuotes.date,
      })
      .from(priceQuotes)
      .where(inArray(priceQuotes.assetId, [...assetIds]))
      .orderBy(priceQuotes.assetId, desc(priceQuotes.date));

    /*
     * SPEC-008 BR-008-24 (#271): per asset, the newer of the intraday quote and
     * the latest official close — by the rule valuation prices by, so the
     * stamp never names a quote the figure beside it is not using. An asset
     * outside the intraday set keeps a weeks-old `latest_quotes` row while
     * COTAHIST keeps publishing its close; stamping the portfolio with that
     * row would say it is weeks behind when it is not. The close's instant is
     * that day's session close.
     */
    const calendar = new B3TradingCalendar();
    const quoteBy = new Map(quotes.map((row) => [row.assetId, row.quotedAt]));
    const closeBy = new Map(closes.map((row) => [row.assetId, BusinessDate.of(row.date)]));
    let freshest: Date | null = null;
    for (const assetId of new Set([...quoteBy.keys(), ...closeBy.keys()])) {
      const quotedAt = quoteBy.get(assetId) ?? null;
      const closeDate = closeBy.get(assetId) ?? null;
      const shown =
        closeDate !== null && officialCloseIsShown(quotedAt, closeDate)
          ? (calendar.sessionFor(closeDate)?.closeUtc ?? new Date(`${closeDate}T20:00:00Z`))
          : quotedAt;
      if (shown !== null && (freshest === null || shown > freshest)) freshest = shown;
    }
    return freshest;
  }

  /**
   * SPEC-020 BR-020-26 / #98 — **has this tenant's position cache ever held a
   * row**, including one closed to zero.
   *
   * Every other read here filters `quantity > 0`, because a closed position is
   * worth nothing and would render as a zero row. This one deliberately does
   * not: the dashboard's onboarding empty state has to tell a brand-new account
   * apart from one that entered its ledger by hand and has since sold
   * everything, and a closed position is the only trace the second leaves.
   *
   * SPEC-007's cache, not the ledger — a `SELECT 1 … LIMIT 1` over an indexed
   * tenant-scoped table, which is what keeps BR-016-05 true on the screen with
   * the tightest budget in the product.
   *
   * Kept off `ReportDataPort` alongside `lastImportAt`, `latestQuoteAt` and
   * `earliestSnapshotDate`: one caller needs it, and widening the shared port
   * would oblige the other four — and every hand-written fake — to carry a
   * method they never call.
   */
  async hasAnyPosition(): Promise<boolean> {
    const rows = await this.tx
      .select({ one: sql<number>`1` })
      .from(positions)
      .limit(1);
    return rows.length > 0;
  }

  /** The `all` period's anchor — the first date this tenant has a snapshot for. */
  async earliestSnapshotDate(): Promise<BusinessDate | null> {
    const rows = await this.tx
      .select({ date: dailyValuationSnapshots.date })
      .from(dailyValuationSnapshots)
      .orderBy(asc(dailyValuationSnapshots.date))
      .limit(1);
    return (rows[0]?.date as BusinessDate | undefined) ?? null;
  }
}

/**
 * AR-11 — one tenant transaction for the whole page render, so RLS context is
 * set exactly once and every figure comes from one consistent view.
 */
export async function withReportPort<T>(
  userId: UserId,
  fn: (port: DrizzleReportDataPort) => Promise<T>,
): Promise<T> {
  return withTenant(userId, (tx) => fn(new DrizzleReportDataPort(tx, userId)));
}

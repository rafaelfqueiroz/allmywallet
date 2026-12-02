import { logger } from '@/lib/logger';
import type { Database } from '@/db/client';
import { BusinessDate, type Clock } from '@/core/shared/clock';
import { Quantity } from '@/core/shared/money';
import {
  QuoteProviderErrorCode,
  type BudgetCounterPort,
  type IndexSeriesCode,
  type IndexSeriesProvider,
  type IndexSeriesRepositoryPort,
  type QuoteProvider,
  type QuoteRuntimeStatePort,
  type TradingCalendar,
} from '@/core/quotes/ports';
import {
  isHoldActive,
  refusalHoldUntil,
  quotaReportFromError,
  retryAfterSecondsFromError,
} from '@/core/quotes/quota-state';
import { nextSessionOpen } from '@/core/quotes/trading-days';
import { BcbSgsErrorCode, sgsRequestWindows } from '@/adapters/quotes/bcb-sgs';
import { indexCallDoneToday, loadIntradayPlan } from './intraday-plan-loader';
import {
  buildIndexSeriesProvider,
  buildQuoteProvider,
  buildQuotesComposition,
  resolveQuoteBudgetConfig,
} from './composition';

export interface BcbSyncDeps {
  /** Where the counter and the runtime state live; the process-wide pool by default. */
  readonly database: Database;
  readonly clock: Clock;
  readonly indexSeriesRepository: IndexSeriesRepositoryPort;
  readonly provider: IndexSeriesProvider;
  readonly quoteProvider: QuoteProvider;
  readonly calendar: TradingCalendar;
  /** BR-008-21: the IBOV request is counted like any other. */
  readonly budgetCounter: BudgetCounterPort;
  /** BR-008-27: a refusal hold in effect skips the fetch; a 429 here sets it. */
  readonly runtimeState: QuoteRuntimeStatePort;
}

/**
 * SPEC-008 `bcb.sync` — BCB SGS series 12 (CDI), 433 (IPCA), 11 (Selic),
 * fetched once daily. "Backfill history" (spec AC) means: on first load
 * (nothing stored yet) fetch from `BACKFILL_START`; every later run fetches
 * only since the latest stored point, so a daily sync is a small
 * incremental request, not a full re-download.
 *
 * #123: the range is walked in windows BCB accepts (`sgsRequestWindows`),
 * oldest first, each stored before the next is requested. A failed window
 * ends that series' run and keeps what is already stored, so the next run
 * resumes from `latestDate` rather than from `BACKFILL_START` (AR-19).
 *
 * BR-008-27: a series that failed fails the job, once the cycle is done —
 * the other series and IBOV are still attempted first. That hands it to the
 * queue's retry policy (`queues.ts`: three retries with backoff), and a
 * failure that outlasts them dead-letters into the `job_failed` alert. A
 * logged-and-returned failure did neither, which is how #123 went unnoticed
 * for months.
 *
 * `BACKFILL_START` is a one-time technical default for how far back the
 * initial load reaches, not a business threshold — SPEC-002's registry
 * governs cadences/thresholds/budgets an operator tunes; this is neither.
 */
const BACKFILL_START = BusinessDate.of('2000-01-01');
const SGS_CODES: readonly IndexSeriesCode[] = ['CDI', 'IPCA', 'SELIC'];

export async function handleBcbSync(overrides?: Partial<BcbSyncDeps>): Promise<void> {
  const composition = buildQuotesComposition(overrides?.database);
  const clock = overrides?.clock ?? composition.clock;
  const indexSeriesRepository =
    overrides?.indexSeriesRepository ?? composition.indexSeriesRepository;
  const provider = overrides?.provider ?? buildIndexSeriesProvider();
  const calendar = overrides?.calendar ?? composition.calendar;
  const budgetCounter = overrides?.budgetCounter ?? composition.budgetCounter;
  const runtimeState = overrides?.runtimeState ?? composition.runtimeState;

  let totalPoints = 0;
  const failed: IndexSeriesCode[] = [];
  for (const code of SGS_CODES) {
    const latest = await indexSeriesRepository.latestDate(code);
    const since = latest ?? BACKFILL_START;
    for (const window of sgsRequestWindows(since, clock.today())) {
      const fetched = await provider.fetchSeries(code, window.since, window.until);
      if (!fetched.ok) {
        // A window BCB holds nothing for is empty, not broken.
        if (fetched.error.code === BcbSgsErrorCode.NO_DATA) continue;
        logger.error(
          { queue: 'bcb.sync', code, window, err: fetched.error },
          'bcb.sync fetch failed',
        );
        failed.push(code);
        break;
      }
      // AR-19: `upsertPoints` is keyed `(code, date)` — a retried sync for
      // dates already stored overwrites with the same values, not a duplicate.
      await indexSeriesRepository.upsertPoints(fetched.value);
      totalPoints += fetched.value.length;
    }
  }

  // IBOV is not a BCB SGS series (see bcb-sgs.ts) — fetched via the same
  // QuoteProvider equities use, once daily, and stored as an index point
  // rather than a held-asset quote. A pragmatic decision, flagged in the
  // dispatch report: the spec's Description lists IBOV alongside the BCB
  // series but names no source for it, and no BR/AC in scope tests it
  // directly.
  // BR-008-20/21: the IBOV request respects the day's cap like any poll — it
  // uses the slot the plan keeps for it, but not one beyond the allowance.
  const indexAffordable = async (): Promise<boolean> => {
    const config = await resolveQuoteBudgetConfig(overrides?.database);
    const { plan, usedToday } = await loadIntradayPlan({
      clock,
      calendar,
      budgetCounter,
      runtimeState,
      config,
      rankedAssetIds: [],
      indexCallPending: true,
    });
    return plan.canSpendIndex(usedToday);
  };
  const quoteProvider = overrides?.quoteProvider ?? (await buildQuoteProvider(overrides?.database));
  // SPEC-008 BR-008-27: a hold in effect means no quote request goes out — the
  // IBOV point is skipped for today, not retried against a refusing provider.
  const now = clock.now();
  const heldUntil = await runtimeState.getHoldUntil();
  const today = clock.today();
  if (isHoldActive(heldUntil, now)) {
    logger.info(
      { queue: 'bcb.sync', heldUntil: heldUntil?.toISOString() },
      'bcb.sync: IBOV fetch skipped — quote requests held after a provider refusal',
    );
  } else if (await indexCallDoneToday(runtimeState, indexSeriesRepository, today)) {
    // SPEC-008 BR-008-21 (#271): one IBOV request a day, however many times
    // pg-boss retries this job or worker-start catch-up runs it.
    logger.info({ queue: 'bcb.sync' }, 'bcb.sync: IBOV already requested today; not fetched again');
  } else if (!(await indexAffordable())) {
    logger.warn(
      { queue: 'bcb.sync' },
      "bcb.sync: IBOV fetch skipped — today's request allowance is spent",
    );
  } else {
    await runtimeState.setMarker('index_attempt', today);
    // SPEC-008 BR-008-21: every request sent counts against the window, the
    // IBOV fetch included — counted before it is sent, so a refusal or a
    // network error with no response is counted too.
    await budgetCounter.increment(clock.today(), 'scheduled');
    const ibov = await quoteProvider.fetchQuote('^BVSP');
    if (ibov.ok) {
      if (ibov.value.quota) {
        await runtimeState.setProviderQuota({ ...ibov.value.quota, observedAt: now });
      }
      // Money and Quantity are both plain-decimal wrappers over the same
      // string representation (core/shared/money.ts) — round-tripping through
      // the string, not a JS number, keeps AR-06 intact while converting
      // between the two branded types.
      await indexSeriesRepository.upsertPoints([
        {
          code: 'IBOV',
          date: clock.today(),
          value: Quantity.fromString(ibov.value.price.toString()),
          source: ibov.value.source,
        },
      ]);
      totalPoints += 1;
    } else {
      const quota = quotaReportFromError(ibov.error);
      if (quota) await runtimeState.setProviderQuota({ ...quota, observedAt: now });
      if (ibov.error.code === QuoteProviderErrorCode.QUOTA_REFUSED) {
        await runtimeState.setHoldUntil(
          refusalHoldUntil(
            now,
            quota,
            retryAfterSecondsFromError(ibov.error),
            nextSessionOpen((date) => calendar.sessionFor(date), now, clock.today()),
          ),
          'SPEC-008 BR-008-27: the provider refused a request (HTTP 429); every quote request is held',
        );
      }
      logger.warn({ queue: 'bcb.sync', err: ibov.error }, 'bcb.sync: IBOV fetch failed');
    }
  }

  logger.info({ queue: 'bcb.sync', totalPoints, failed }, 'bcb.sync cycle complete');
  if (failed.length > 0) {
    throw new Error(`bcb.sync: ${failed.join(', ')} did not complete; the queue retries it`);
  }
}

import { isQuoteStale } from './staleness';
import { QuoteProviderErrorCode } from './ports';
import { quotaReportFromError, retryAfterSecondsFromError } from './quota-state';
import type {
  Asset,
  BudgetCounterPort,
  Clock,
  ProviderQuotaReport,
  QuoteProvider,
  QuoteRepositoryPort,
} from './ports';

export interface PollAssetPorts {
  readonly repository: QuoteRepositoryPort;
  readonly provider: QuoteProvider;
  readonly budgetCounter: BudgetCounterPort;
  readonly clock: Clock;
}

export interface PollAssetOptions {
  /** BR-008-02/22: an asset is due when its last attempt is older than this (`IntradayPlan.spacingMinutes`). */
  readonly spacingMinutes: number;
  /** BR-008-20/21: whether one more scheduled request fits today (`IntradayPlan.canSpend`). */
  readonly canSpend: (usedToday: number) => boolean;
  /**
   * BR-008-27: when this asset's last *failed* attempt was, if it has one —
   * a failure never advances `latest_quotes.fetched_at`, so without this a
   * failing asset would be due again on the very next cycle.
   */
  readonly lastFailedAttemptAt?: Date | null;
}

export interface PollAssetResult {
  readonly asset: Asset;
  readonly outcome:
    'polled' | 'already_fresh' | 'backing_off' | 'skipped_budget' | 'failed' | 'refused';
  /** BR-008-19: the provider's quota report on this response, when one was sent. */
  readonly quota?: ProviderQuotaReport;
  /** BR-008-27: present on `refused` when the provider said how long to wait. */
  readonly retryAfterSeconds?: number;
}

/**
 * SPEC-008 BR-008-05/22: one asset's poll, called by the `quotes.poll` handler
 * for an asset in the intraday set only, and only while the session is open
 * (the caller's job — see `worker/handlers/quotes.ts`'s AR-18 gate).
 *
 * AR-19: idempotent under pg-boss retry. A retried job for the same asset
 * within the same spacing window finds `already_fresh` from the previous
 * successful attempt (or `backing_off` after a failed one) and makes **no**
 * second provider call — this is what stops a retry from double-spending the
 * quota, not a dedup table.
 *
 * BR-008-21: **every request sent counts**, accepted or refused. The request
 * is counted *before* it is sent, so a refusal, a provider fault and a network
 * error with no response at all are all counted — the provider records a
 * refused call against the window, and a crash between counting and sending
 * over-counts by one, the safe direction for a quota.
 */
export async function pollHeldAsset(
  ports: PollAssetPorts,
  asset: Asset,
  options: PollAssetOptions,
): Promise<PollAssetResult> {
  const now = ports.clock.now();
  const stored = await ports.repository.getLatestQuote(asset.id);
  if (stored && !isQuoteStale(true, options.spacingMinutes, now, stored.fetchedAt)) {
    return { asset, outcome: 'already_fresh' };
  }
  // BR-008-27: a failed asset waits its spacing too, instead of every cycle.
  const failedAt = options.lastFailedAttemptAt ?? null;
  if (failedAt && !isQuoteStale(true, options.spacingMinutes, now, failedAt)) {
    return { asset, outcome: 'backing_off' };
  }

  const today = ports.clock.today();
  const usage = await ports.budgetCounter.usageBetween(today, today);
  // BR-008-22/BR-008-24: if today's allowance is spent, skip — the stored
  // value (if any) is what BR-008-24 shows, marked for what it is.
  if (!options.canSpend(usage.scheduled)) {
    return { asset, outcome: 'skipped_budget' };
  }

  await ports.budgetCounter.increment(today, 'scheduled');
  const fetched = await ports.provider.fetchQuote(asset.code);
  if (!fetched.ok) {
    const quota = quotaReportFromError(fetched.error);
    const withQuota = quota ? { quota } : {};
    if (fetched.error.code === QuoteProviderErrorCode.QUOTA_REFUSED) {
      const retryAfterSeconds = retryAfterSecondsFromError(fetched.error);
      return {
        asset,
        outcome: 'refused',
        ...withQuota,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    }
    return { asset, outcome: 'failed', ...withQuota };
  }

  await ports.repository.upsertLatestQuote({
    assetId: asset.id,
    price: fetched.value.price,
    quotedAt: fetched.value.quotedAt,
    fetchedAt: now,
    source: fetched.value.source,
  });
  return {
    asset,
    outcome: 'polled',
    ...(fetched.value.quota ? { quota: fetched.value.quota } : {}),
  };
}

import type { DomainError } from '@/core/shared/domain-error';
import type { ProviderQuotaObservation, ProviderQuotaReport } from './ports';

/**
 * SPEC-008 BR-008-19/BR-008-27 — pure helpers over the provider's quota
 * report and the refusal hold. The I/O (reading and persisting them) lives in
 * the worker handlers and `QuoteRuntimeStatePort`.
 *
 * `DomainError` contexts are primitives only (AR-39), so the adapter flattens
 * a failed response's quota headers into these keys and this module reads
 * them back.
 */
export const QuotaContextKey = {
  RETRY_AFTER_SECONDS: 'retryAfterSeconds',
  LIMIT: 'quotaLimit',
  REMAINING: 'quotaRemaining',
  WINDOW: 'quotaWindow',
} as const;

function numberAt(context: DomainError['context'], key: string): number | undefined {
  const value = context[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The quota report carried on a failed response, or `undefined` when it carried none. */
export function quotaReportFromError(error: DomainError): ProviderQuotaReport | undefined {
  const limit = numberAt(error.context, QuotaContextKey.LIMIT);
  const remaining = numberAt(error.context, QuotaContextKey.REMAINING);
  const windowValue = error.context[QuotaContextKey.WINDOW];
  const window = typeof windowValue === 'string' ? windowValue : undefined;
  if (limit === undefined && remaining === undefined && window === undefined) return undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(window !== undefined ? { window } : {}),
  };
}

export function retryAfterSecondsFromError(error: DomainError): number | undefined {
  return numberAt(error.context, QuotaContextKey.RETRY_AFTER_SECONDS);
}

/**
 * BR-008-27: hold until the later of the provider's `retry-after` and the next
 * session's open — one refused call per day instead of one per cycle. A missing
 * `retry-after` (or none for a calendar with no next open) falls back to the
 * other bound; with neither, the hold is a day, never zero.
 */
export function holdUntil(
  now: Date,
  retryAfterSeconds: number | undefined,
  nextOpen: Date | null,
): Date {
  const candidates: number[] = [];
  if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
    candidates.push(now.getTime() + retryAfterSeconds * 1000);
  }
  if (nextOpen !== null) candidates.push(nextOpen.getTime());
  if (candidates.length === 0) candidates.push(now.getTime() + 24 * 60 * 60 * 1000);
  return new Date(Math.max(...candidates));
}

/** BR-008-27: a hold is in effect while its instant is still ahead. */
export function isHoldActive(until: Date | null, now: Date): boolean {
  return until !== null && until.getTime() > now.getTime();
}

/**
 * SPEC-008 BR-008-27 (#271): how long a 429 holds quote requests. brapi also
 * enforces a per-minute limit (and one request in flight), and answers a
 * burst with the same status; holding a whole day for that would be wrong. So
 * the hold runs to the next session only when the plan's **quota** is
 * exhausted — `x-ratelimit-remaining` is 0, or absent so that nothing says
 * otherwise. With quota left it is `retry-after` alone (60 s if absent).
 */
export const RATE_LIMIT_FALLBACK_HOLD_SECONDS = 60;

export function refusalHoldUntil(
  now: Date,
  quota: ProviderQuotaReport | undefined,
  retryAfterSeconds: number | undefined,
  nextOpen: Date | null,
): Date {
  const exhausted = quota?.remaining === undefined || quota.remaining <= 0;
  if (exhausted) return holdUntil(now, retryAfterSeconds, nextOpen);
  const seconds =
    retryAfterSeconds !== undefined && retryAfterSeconds > 0
      ? retryAfterSeconds
      : RATE_LIMIT_FALLBACK_HOLD_SECONDS;
  return new Date(now.getTime() + seconds * 1000);
}

/**
 * BR-008-19: the provider's remaining count caps spending. Observed today it is
 * authoritative. A report from an earlier day still binds when it was at or
 * below the on-demand reserve — the window had no room then and nothing newer
 * says it has since — until it is older than the window itself, when the quota
 * it described has rolled off. A newer report simply replaces it.
 */
export function bindingProviderRemaining(
  observation: ProviderQuotaObservation | null,
  now: Date,
  windowDays: number,
  reserve: number,
  isSameBusinessDay: (instant: Date) => boolean,
): number | null {
  if (observation === null || observation.remaining === undefined) return null;
  if (isSameBusinessDay(observation.observedAt)) return observation.remaining;
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  if (now.getTime() - observation.observedAt.getTime() >= windowMs) return null;
  return observation.remaining <= reserve ? observation.remaining : null;
}

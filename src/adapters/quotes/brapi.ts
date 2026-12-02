import { z } from 'zod';
import { Money } from '@/core/shared/money';
import { domainError, type DomainError } from '@/core/shared/domain-error';
import { err, ok, type Result } from '@/core/shared/result';
import {
  QuoteProviderErrorCode,
  type ProviderQuotaReport,
  type QuoteProvider,
  type QuoteProviderResult,
} from '@/core/quotes/ports';
import { QuotaContextKey } from '@/core/quotes/quota-state';
import { extractJsonDecimalField } from './decimal-json';

/**
 * SPEC-008 BR-008-01/26/DL-008-01 — the free-tier brapi.dev client, selected
 * when `quotes.provider` resolves to the registry's brapi option
 * (`src/config/registry.ts`). One ticker per call (BR-008-19), ~30 min delay
 * (BR-008-01). AR-02/AR-03: `QuoteProvider` is the port; this is the
 * one implementation v1 ships, swappable by config without touching
 * valuation logic (BR-008-26).
 *
 * DV-11: named for the role in `core/quotes/ports.ts` (`QuoteProvider`), not
 * this class — callers depend on the interface, never on `BrapiQuoteProvider`
 * directly.
 */
const brapiResponseSchema = z.object({
  results: z
    .array(
      z.object({
        symbol: z.string(),
        // regularMarketPrice is read separately from the raw body text via
        // extractJsonDecimalField — never through this parsed number field,
        // which is only used for shape validation ("is a number present").
        regularMarketPrice: z.number().nullable().optional(),
        regularMarketTime: z.string().optional(),
      }),
    )
    .default([]),
});

export interface BrapiConfig {
  readonly baseUrl?: string;
  /**
   * #151 — sent as `Authorization: Bearer`, brapi's documented scheme, never
   * as a `?token=` query parameter: a URL is what ends up in fetch
   * breadcrumbs, traces and proxy logs, and a header is not.
   */
  readonly apiToken?: string;
  /** Persisted alongside every quote so BR-008-04 can name the source (`quotes.provider`'s resolved value). */
  readonly source: string;
}

const DEFAULT_BASE_URL = 'https://brapi.dev/api';
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;

/** A header that is a non-negative whole count, or `undefined` — never NaN. */
function countHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * SPEC-008 BR-008-19: brapi reports the plan's quota on every response
 * (`x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-window`). The
 * per-minute `ratelimit-*` headers are a different limit and are ignored here.
 * Counts, not money — plain numbers are right (AR-06).
 */
function parseQuota(headers: Headers): ProviderQuotaReport | undefined {
  const limit = countHeader(headers, 'x-ratelimit-limit');
  const remaining = countHeader(headers, 'x-ratelimit-remaining');
  const window = headers.get('x-ratelimit-window')?.trim() || undefined;
  if (limit === undefined && remaining === undefined && window === undefined) return undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(window !== undefined ? { window } : {}),
  };
}

/** Flattened into a `DomainError` context, which carries primitives only (AR-39). */
function quotaContext(
  quota: ProviderQuotaReport | undefined,
  retryAfterSeconds?: number,
): Record<string, number | string> {
  return {
    ...(quota?.limit !== undefined ? { [QuotaContextKey.LIMIT]: quota.limit } : {}),
    ...(quota?.remaining !== undefined ? { [QuotaContextKey.REMAINING]: quota.remaining } : {}),
    ...(quota?.window !== undefined ? { [QuotaContextKey.WINDOW]: quota.window } : {}),
    ...(retryAfterSeconds !== undefined
      ? { [QuotaContextKey.RETRY_AFTER_SECONDS]: retryAfterSeconds }
      : {}),
  };
}

export class BrapiQuoteProvider implements QuoteProvider {
  private readonly baseUrl: string;

  constructor(private readonly config: BrapiConfig) {
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  }

  private headers(): Record<string, string> {
    return this.config.apiToken ? { Authorization: `Bearer ${this.config.apiToken}` } : {};
  }

  async fetchQuote(ticker: string): Promise<Result<QuoteProviderResult, DomainError>> {
    const url = new URL(`${this.baseUrl}/quote/${encodeURIComponent(ticker)}`);

    let rawBody: string;
    let status: number;
    let quota: ProviderQuotaReport | undefined;
    let retryAfterSeconds: number | undefined;
    try {
      const response = await fetch(url, { method: 'GET', headers: this.headers() });
      status = response.status;
      quota = parseQuota(response.headers);
      retryAfterSeconds = countHeader(response.headers, 'retry-after');
      rawBody = await response.text();
    } catch {
      // Network failure — a genuine transient fault (BR-008-27), not "ticker unknown".
      return err(domainError(QuoteProviderErrorCode.UNAVAILABLE, { ticker }));
    }

    // SPEC-008 BR-008-27: a 429 is the plan's quota refusing us, not a fault to
    // retry — the caller holds every quote request until `retry-after`.
    if (status === HTTP_TOO_MANY_REQUESTS) {
      return err(
        domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
          ticker,
          status,
          ...quotaContext(quota, retryAfterSeconds),
        }),
      );
    }

    // #151: a missing or invalid token (401) and a plan that does not cover
    // the ticker (403) are refusals of *us*, not evidence the ticker does not
    // exist — reporting them as NOT_FOUND would call every held asset unknown.
    if (status >= 500 || status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
      return err(
        domainError(QuoteProviderErrorCode.UNAVAILABLE, { ticker, status, ...quotaContext(quota) }),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return err(
        domainError(QuoteProviderErrorCode.UNAVAILABLE, { ticker, status, ...quotaContext(quota) }),
      );
    }

    const shape = brapiResponseSchema.safeParse(parsed);
    if (!shape.success || shape.data.results.length === 0) {
      // BR-008-18: the provider does not have this ticker — a domain outcome, not a fault.
      return err(domainError(QuoteProviderErrorCode.NOT_FOUND, { ticker, ...quotaContext(quota) }));
    }

    const result = shape.data.results[0];
    if (!result || result.regularMarketPrice === null || result.regularMarketPrice === undefined) {
      return err(domainError(QuoteProviderErrorCode.NOT_FOUND, { ticker, ...quotaContext(quota) }));
    }

    // AR-06: the money field is read from the raw response text, never from
    // `result.regularMarketPrice` (already a JS `number` by the time Zod saw
    // it) — see decimal-json.ts.
    const priceText = extractJsonDecimalField(rawBody, 'regularMarketPrice');
    if (priceText === null) {
      return err(
        domainError(QuoteProviderErrorCode.UNAVAILABLE, { ticker, status, ...quotaContext(quota) }),
      );
    }

    const quotedAt = result.regularMarketTime ? new Date(result.regularMarketTime) : new Date();

    return ok({
      ticker: result.symbol,
      price: Money.fromString(priceText),
      quotedAt,
      source: this.config.source,
      ...(quota ? { quota } : {}),
    });
  }
}

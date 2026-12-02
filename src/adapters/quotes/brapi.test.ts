import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuoteProviderErrorCode } from '@/core/quotes/ports';
import { BrapiQuoteProvider } from './brapi';

/**
 * TS-26: contract-tested against a **recorded** (synthetic, representative)
 * response shape — no test here depends on a live brapi.dev call.
 */
const RECORDED_QUOTE_RESPONSE = `{
  "results": [
    {
      "symbol": "PETR4",
      "shortName": "PETROBRAS PN",
      "regularMarketPrice": 38.42,
      "regularMarketTime": "2026-03-16T13:30:00.000Z",
      "currency": "BRL"
    }
  ],
  "requestedAt": "2026-03-16T14:00:12.000Z"
}`;

const RECORDED_EMPTY_RESULTS = `{ "results": [] }`;

function stubFetch(status: number, body: string, headers: Record<string, string> = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      status,
      headers: new Headers(headers),
      text: () => Promise.resolve(body),
    }),
  );
}

describe('BrapiQuoteProvider (SPEC-008 BR-008-01/19/26)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses a recorded 200 response into a Money price, never through Number()', async () => {
    stubFetch(200, RECORDED_QUOTE_RESPONSE);
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('PETR4');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.price.toString()).toBe('38.42');
      expect(result.value.ticker).toBe('PETR4');
      expect(result.value.source).toBe('brapi_free');
      expect(result.value.quotedAt).toEqual(new Date('2026-03-16T13:30:00.000Z'));
    }
  });

  it('BR-008-18: an empty results array (ticker the provider does not have) is NOT_FOUND, not a fault', async () => {
    stubFetch(200, RECORDED_EMPTY_RESULTS);
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('NOTATICKER');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(QuoteProviderErrorCode.NOT_FOUND);
  });

  it('BR-008-27: a 5xx response is UNAVAILABLE — a transient fault, retried by the caller', async () => {
    stubFetch(503, 'Service Unavailable');
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('PETR4');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
  });

  it('#151: sends the token as a Bearer header and never as a query parameter', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve(RECORDED_QUOTE_RESPONSE),
      });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new BrapiQuoteProvider({ source: 'brapi_free', apiToken: 'tok' });

    await provider.fetchQuote('PETR4');

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).not.toContain('tok');
    expect(init).toMatchObject({ headers: { Authorization: 'Bearer tok' } });
  });

  it('#151: without a token no Authorization header is sent', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve(RECORDED_QUOTE_RESPONSE),
      });
    vi.stubGlobal('fetch', fetchMock);
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });

    await provider.fetchQuote('PETR4');

    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: {} });
  });

  it.each([401, 403])(
    '#151: a %i refusal is UNAVAILABLE — a credential problem, not an unknown ticker',
    async (status) => {
      stubFetch(status, '{"error":true,"message":"token required"}');
      const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
      const result = await provider.fetchQuote('ITSA4');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
    },
  );

  it('a network failure is UNAVAILABLE', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('PETR4');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
  });

  it('malformed JSON is UNAVAILABLE, not a crash', async () => {
    stubFetch(200, '{not json');
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('PETR4');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
  });

  it('preserves precision a float64 round-trip could distort (adversarial fixture)', async () => {
    // A price with more decimal digits than a naive Number() parse would keep
    // stable — proves the raw-text regex extraction, not JSON.parse's number,
    // is what actually feeds Money.
    stubFetch(
      200,
      `{"results":[{"symbol":"TEST3","regularMarketPrice":1234.98765432,"regularMarketTime":"2026-03-16T13:30:00.000Z"}]}`,
    );
    const provider = new BrapiQuoteProvider({ source: 'brapi_free' });
    const result = await provider.fetchQuote('TEST3');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.price.toString()).toBe('1234.98765432');
  });
  describe('SPEC-008 BR-008-19/27 — the provider quota report and the 429 refusal', () => {
    const REFUSAL_BODY = '{"error":true,"message":"Limite mensal de 1.000 requisições atingido"}';

    it('BR-008-27: a 429 is QUOTA_REFUSED, carrying retry-after and the quota headers', async () => {
      stubFetch(429, REFUSAL_BODY, {
        'x-ratelimit-limit': '1000',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-window': 'rolling-30d',
        'retry-after': '34078',
        // the per-minute limit is a different thing and must not leak into the quota
        'ratelimit-limit': '20',
        'ratelimit-remaining': '19',
      });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(QuoteProviderErrorCode.QUOTA_REFUSED);
        expect(result.error.context).toEqual({
          ticker: 'PETR4',
          status: 429,
          quotaLimit: 1000,
          quotaRemaining: 0,
          quotaWindow: 'rolling-30d',
          retryAfterSeconds: 34078,
        });
      }
    });

    it('a 429 without retry-after is still QUOTA_REFUSED, with no retry-after in the details', async () => {
      stubFetch(429, REFUSAL_BODY);
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(QuoteProviderErrorCode.QUOTA_REFUSED);
        expect(result.error.context).toEqual({ ticker: 'PETR4', status: 429 });
      }
    });

    it('BR-008-19: a 200 returns the provider quota report alongside the price', async () => {
      stubFetch(200, RECORDED_QUOTE_RESPONSE, {
        'x-ratelimit-limit': '1000',
        'x-ratelimit-remaining': '412',
        'x-ratelimit-window': 'rolling-30d',
      });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.quota).toEqual({
          limit: 1000,
          remaining: 412,
          window: 'rolling-30d',
        });
      }
    });

    it('a 200 with no quota headers has no quota field', async () => {
      stubFetch(200, RECORDED_QUOTE_RESPONSE);
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok && result.value.quota).toBeFalsy();
    });

    it('garbage header values are undefined, never NaN', async () => {
      stubFetch(200, RECORDED_QUOTE_RESPONSE, {
        'x-ratelimit-limit': 'abc',
        'x-ratelimit-remaining': '-3',
        'x-ratelimit-window': '   ',
      });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.quota).toBeUndefined();
    });

    it('a partial report keeps only the readable fields', async () => {
      stubFetch(200, RECORDED_QUOTE_RESPONSE, {
        'x-ratelimit-remaining': '7',
        'x-ratelimit-limit': '1e3',
      });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok && result.value.quota).toEqual({ remaining: 7 });
    });

    it('a 5xx stays UNAVAILABLE and still reports the quota it was sent', async () => {
      stubFetch(503, 'down', { 'x-ratelimit-remaining': '55' });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
        expect(result.error.context).toMatchObject({ quotaRemaining: 55 });
      }
    });

    it('a 401 stays UNAVAILABLE, not a quota refusal', async () => {
      stubFetch(401, 'no token');
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('PETR4');
      expect(!result.ok && result.error.code).toBe(QuoteProviderErrorCode.UNAVAILABLE);
    });

    it('a NOT_FOUND response also reports the quota headers it carried', async () => {
      stubFetch(200, RECORDED_EMPTY_RESULTS, { 'x-ratelimit-remaining': '9' });
      const result = await new BrapiQuoteProvider({ source: 'brapi_free' }).fetchQuote('X');
      expect(!result.ok && result.error.context).toMatchObject({ quotaRemaining: 9 });
    });
  });
});

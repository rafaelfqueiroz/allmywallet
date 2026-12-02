import { describe, expect, it } from 'vitest';
import { AssetId } from '@/core/shared/ids';
import { Money } from '@/core/shared/money';
import { BusinessDate, FakeClock } from '@/core/shared/clock';
import { err, ok } from '@/core/shared/result';
import { domainError } from '@/core/shared/domain-error';
import { pollHeldAsset, type PollAssetOptions, type PollAssetPorts } from './poll-held-asset';
import { QuoteProviderErrorCode, type Asset } from './ports';
import { QuotaContextKey } from './quota-state';
import { FakeBudgetCounter, FakeQuoteProvider, FakeQuoteRepository } from './test-support';

const PETR4: Asset = {
  id: AssetId.generate(),
  code: 'PETR4',
  name: 'Petrobras',
  assetClass: 'stock',
};

const TODAY = BusinessDate.of('2026-03-16');

function buildPorts(overrides?: Partial<PollAssetPorts>): PollAssetPorts {
  return {
    repository: new FakeQuoteRepository(),
    provider: new FakeQuoteProvider(),
    budgetCounter: new FakeBudgetCounter(),
    clock: new FakeClock('2026-03-16T14:00:00Z'),
    ...overrides,
  };
}

const options: PollAssetOptions = { spacingMinutes: 140, canSpend: (used) => used < 42 };

function quoteOk() {
  return ok({
    ticker: 'PETR4',
    price: Money.fromString('38.42'),
    quotedAt: new Date(),
    source: 'brapi_free',
  });
}

describe('pollHeldAsset (BR-008-05 scheduled polling; AR-19 idempotency)', () => {
  it('polls, persists, and counts exactly one scheduled request for today', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', quoteOk);
    const budgetCounter = new FakeBudgetCounter();
    const ports = buildPorts({ provider, budgetCounter });

    const result = await pollHeldAsset(ports, PETR4, options);
    expect(result.outcome).toBe('polled');
    expect(provider.callCount).toBe(1);
    expect(budgetCounter.incrementCalls).toEqual([{ date: TODAY, kind: 'scheduled' }]);
  });

  it('AR-19: a retried poll within the spacing window makes no second call', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', quoteOk);
    const budgetCounter = new FakeBudgetCounter();
    const ports = buildPorts({ provider, budgetCounter });

    const first = await pollHeldAsset(ports, PETR4, options);
    const retried = await pollHeldAsset(ports, PETR4, options);
    expect(first.outcome).toBe('polled');
    expect(retried.outcome).toBe('already_fresh');
    expect(provider.callCount).toBe(1);
    expect(budgetCounter.incrementCalls).toHaveLength(1);
  });

  it('BR-008-22: an asset is due again only once its spacing has passed', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', quoteOk);
    const clock = new FakeClock('2026-03-16T14:00:00Z');
    const ports = buildPorts({ provider, clock });

    await pollHeldAsset(ports, PETR4, options);
    clock.set('2026-03-16T16:19:00Z'); // 139 minutes later
    expect((await pollHeldAsset(ports, PETR4, options)).outcome).toBe('already_fresh');
    clock.set('2026-03-16T16:21:00Z'); // 141 minutes later
    expect((await pollHeldAsset(ports, PETR4, options)).outcome).toBe('polled');
    expect(provider.callCount).toBe(2);
  });

  it("BR-008-20/22: skips the call when today's allowance is spent, leaving the stored value", async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', quoteOk);
    const budgetCounter = new FakeBudgetCounter();
    budgetCounter.seed('2026-03-16', { scheduled: 42, ondemand: 0 });
    const ports = buildPorts({ provider, budgetCounter });

    const result = await pollHeldAsset(ports, PETR4, options);
    expect(result.outcome).toBe('skipped_budget');
    expect(provider.callCount).toBe(0);
    expect(budgetCounter.incrementCalls).toEqual([]);
  });

  it('BR-008-21/27: a provider failure is counted, reported, and not retried here', async () => {
    const provider = new FakeQuoteProvider(); // no result registered -> NOT_FOUND
    const budgetCounter = new FakeBudgetCounter();
    const ports = buildPorts({ provider, budgetCounter });
    const result = await pollHeldAsset(ports, PETR4, options);
    expect(result.outcome).toBe('failed');
    expect(provider.callCount).toBe(1);
    expect(budgetCounter.incrementCalls).toHaveLength(1);
  });

  it('BR-008-27: a failed asset backs off for its spacing instead of being due every cycle', async () => {
    const provider = new FakeQuoteProvider();
    const ports = buildPorts({ provider });
    const lastFailedAttemptAt = new Date('2026-03-16T13:30:00Z'); // 30 min before "now"
    const result = await pollHeldAsset(ports, PETR4, { ...options, lastFailedAttemptAt });
    expect(result.outcome).toBe('backing_off');
    expect(provider.callCount).toBe(0);

    const old = new Date('2026-03-16T11:00:00Z'); // 180 minutes before "now"
    const due = await pollHeldAsset(ports, PETR4, { ...options, lastFailedAttemptAt: old });
    expect(due.outcome).toBe('failed');
    expect(provider.callCount).toBe(1);
  });

  it('BR-008-27: a refusal is counted and reports retry-after and the quota, for the caller to hold on', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', () =>
      err(
        domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {
          ticker: 'PETR4',
          [QuotaContextKey.RETRY_AFTER_SECONDS]: 34078,
          [QuotaContextKey.LIMIT]: 1000,
          [QuotaContextKey.REMAINING]: 0,
          [QuotaContextKey.WINDOW]: 'rolling-30d',
        }),
      ),
    );
    const budgetCounter = new FakeBudgetCounter();
    const ports = buildPorts({ provider, budgetCounter });

    const result = await pollHeldAsset(ports, PETR4, options);
    expect(result.outcome).toBe('refused');
    expect(result.retryAfterSeconds).toBe(34078);
    expect(result.quota).toEqual({ limit: 1000, remaining: 0, window: 'rolling-30d' });
    expect(budgetCounter.incrementCalls).toHaveLength(1);
  });

  it('BR-008-19: a refusal without retry-after still reports the outcome', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', () => err(domainError(QuoteProviderErrorCode.QUOTA_REFUSED, {})));
    const result = await pollHeldAsset(buildPorts({ provider }), PETR4, options);
    expect(result.outcome).toBe('refused');
    expect(result.retryAfterSeconds).toBeUndefined();
    expect(result.quota).toBeUndefined();
  });

  it('BR-008-19: the quota report of a successful response is passed back', async () => {
    const provider = new FakeQuoteProvider();
    provider.set('PETR4', () =>
      ok({
        ticker: 'PETR4',
        price: Money.fromString('38.42'),
        quotedAt: new Date(),
        source: 'brapi_free',
        quota: { limit: 1000, remaining: 411 },
      }),
    );
    const result = await pollHeldAsset(buildPorts({ provider }), PETR4, options);
    expect(result.quota).toEqual({ limit: 1000, remaining: 411 });
  });
});

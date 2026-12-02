import { describe, expect, it } from 'vitest';
import { AssetId } from '@/core/shared/ids';
import { Money } from '@/core/shared/money';
import type { PollingPriorityInput } from './ports';
import { rankPollingSet } from './polling-priority';

function asset(code: string, watched: boolean, value: string | null): PollingPriorityInput {
  return {
    assetId: AssetId.generate(),
    code,
    watched,
    marketValue: value === null ? null : Money.fromString(value),
  };
}

const codesOf = (inputs: readonly PollingPriorityInput[]) =>
  rankPollingSet(inputs).map((id) => inputs.find((i) => i.assetId === id)?.code);

describe('rankPollingSet (BR-008-22)', () => {
  it('watched assets come first, then position value descending', () => {
    const inputs = [
      asset('BIG', false, '90000'),
      asset('WATCHED_SMALL', true, '10'),
      asset('MID', false, '5000'),
      asset('WATCHED_BIG', true, '70000'),
    ];
    expect(codesOf(inputs)).toEqual(['WATCHED_BIG', 'WATCHED_SMALL', 'BIG', 'MID']);
  });

  it('compares values as decimals, not floats or strings', () => {
    const inputs = [
      asset('B', false, '9.99999999'),
      asset('A', false, '10'),
      asset('C', false, '100'),
    ];
    expect(codesOf(inputs)).toEqual(['C', 'A', 'B']);
  });

  it('an asset nothing prices ranks last within its tier', () => {
    const inputs = [
      asset('UNPRICED', false, null),
      asset('PRICED', false, '1'),
      asset('WATCHED_UNPRICED', true, null),
    ];
    expect(codesOf(inputs)).toEqual(['WATCHED_UNPRICED', 'PRICED', 'UNPRICED']);
  });

  it('ties break by code ascending, so the set never churns', () => {
    const inputs = [
      asset('ZZZ3', false, '100'),
      asset('AAA3', false, '100'),
      asset('MMM3', false, '100'),
    ];
    expect(codesOf(inputs)).toEqual(['AAA3', 'MMM3', 'ZZZ3']);
    expect(codesOf([...inputs].reverse())).toEqual(['AAA3', 'MMM3', 'ZZZ3']);
  });

  it('two unpriced assets tie-break by code too, and the input is not mutated', () => {
    const inputs = [asset('B', false, null), asset('A', false, null)];
    expect(codesOf(inputs)).toEqual(['A', 'B']);
    expect(inputs.map((i) => i.code)).toEqual(['B', 'A']);
  });

  it('an empty polling set ranks to nothing', () => {
    expect(rankPollingSet([])).toEqual([]);
  });
});

import type { AssetId } from '@/core/shared/ids';
import type { PollingPriorityInput } from './ports';

/**
 * SPEC-008 BR-008-22 — the intraday ranking: an active, unmuted watch rule
 * (SPEC-018) first, then position market value summed across all users, then
 * the asset code ascending so the order is deterministic (the set must not
 * churn between cycles on ties). An asset nothing prices ranks last among its
 * watch tier. Pure; the adapter gathers the facts.
 *
 * Market values are compared as `Money` (decimal), never as JS numbers (AR-06).
 */
export function rankPollingSet(inputs: readonly PollingPriorityInput[]): readonly AssetId[] {
  return [...inputs]
    .sort((a, b) => {
      if (a.watched !== b.watched) return a.watched ? -1 : 1;
      if (a.marketValue === null && b.marketValue !== null) return 1;
      if (a.marketValue !== null && b.marketValue === null) return -1;
      if (a.marketValue !== null && b.marketValue !== null) {
        const byValue = b.marketValue.comparedTo(a.marketValue);
        if (byValue !== 0) return byValue;
      }
      return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
    })
    .map((input) => input.assetId);
}

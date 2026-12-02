import { resolveConfig } from '@/config/resolve';
import { B3TradingCalendar } from '@/adapters/calendar/b3-calendar';
import { intradayFreshnessMinutes, intradaySpacingMinutes } from '@/core/quotes/intraday-plan';
import type { UserId } from '@/core/shared/ids';

/**
 * SPEC-008 BR-008-15/24 (#271) — the two numbers every reader of intraday
 * freshness needs, derived from config + calendar exactly as `planIntraday`
 * derives them (`core/quotes/intraday-plan.ts` is the one source).
 *
 * `spacingMinutes` is how often an intraday-set asset is refreshed (what the
 * UI states); `freshnessMinutes` is the staleness threshold (spacing plus the
 * poll cron's lateness). Reads run on the caller's handle, so a request
 * already inside a tenant transaction does not take a second connection.
 */
export interface IntradayTiming {
  readonly spacingMinutes: number;
  readonly freshnessMinutes: number;
}

type Handle = Parameters<typeof resolveConfig>[1]['db'];

export async function resolveIntradayTiming(db: Handle, userId?: UserId): Promise<IntradayTiming> {
  const options = userId ? { db, userId } : { db };
  const [cadence, polls] = await Promise.all([
    resolveConfig('quotes.cadence_minutes', options),
    resolveConfig('quotes.intraday_polls_per_asset', options),
  ]);
  const input = {
    pollsPerAsset: polls.value,
    sessionMinutes: new B3TradingCalendar().regularSessionMinutes(),
    cadenceFloorMinutes: cadence.value,
  };
  return {
    spacingMinutes: intradaySpacingMinutes(input),
    freshnessMinutes: intradayFreshnessMinutes(input),
  };
}

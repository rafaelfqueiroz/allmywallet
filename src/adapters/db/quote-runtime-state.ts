import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '@/db/client';
import { runtimeState } from '@/db/schema/config';
import type {
  ProviderQuotaObservation,
  QuoteMarker,
  QuoteRuntimeStatePort,
} from '@/core/quotes/ports';

/**
 * SPEC-008 BR-008-23/BR-008-27 — the refusal hold and the provider's last
 * reported quota, kept in `runtime_state` so they survive a worker restart and
 * a deploy (SPEC-002 BR-002-05/06: autonomous state, never operator config).
 *
 * **Not registry keys.** `setRuntimeState` (`@/config/runtime-state`) only
 * accepts a `ConfigKey` and audits every write; these are neither operator
 * settings nor rare — the quota report is rewritten on every poll, which would
 * flood `audit_log` — so they are written here directly to the same table, under
 * names no registry entry claims. `resolveConfig`/the effective-config view
 * read by registry key, so nothing surfaces them as something an operator can
 * set. Shared, no personal data (AR-15), no `withTenant`.
 */
const HOLD_KEY = 'quotes.refusal_hold';
const QUOTA_KEY = 'quotes.provider_quota';
const markerKey = (name: QuoteMarker) => `quotes.marker.${name}`;
const markerSchema = z.object({ value: z.string() });

const holdSchema = z.object({ until: z.string() });
const quotaSchema = z.object({
  limit: z.number().optional(),
  remaining: z.number().optional(),
  window: z.string().optional(),
  observedAt: z.string(),
});

export class DrizzleQuoteRuntimeState implements QuoteRuntimeStatePort {
  constructor(private readonly db: Database) {}

  private async read(key: string): Promise<unknown> {
    const rows = await this.db
      .select({ value: runtimeState.value })
      .from(runtimeState)
      .where(eq(runtimeState.key, key))
      .limit(1);
    return rows[0]?.value;
  }

  private async write(key: string, value: unknown, reason: string): Promise<void> {
    const updatedAt = new Date();
    await this.db
      .insert(runtimeState)
      .values({ key, value, reason, updatedAt })
      .onConflictDoUpdate({ target: runtimeState.key, set: { value, reason, updatedAt } });
  }

  async getHoldUntil(): Promise<Date | null> {
    const parsed = holdSchema.safeParse(await this.read(HOLD_KEY));
    if (!parsed.success) return null;
    const until = new Date(parsed.data.until);
    return Number.isNaN(until.getTime()) ? null : until;
  }

  async setHoldUntil(until: Date, reason: string): Promise<void> {
    await this.write(HOLD_KEY, { until: until.toISOString() }, reason);
  }

  async clearHold(): Promise<void> {
    await this.db.delete(runtimeState).where(eq(runtimeState.key, HOLD_KEY));
  }

  async getProviderQuota(): Promise<ProviderQuotaObservation | null> {
    const parsed = quotaSchema.safeParse(await this.read(QUOTA_KEY));
    if (!parsed.success) return null;
    const observedAt = new Date(parsed.data.observedAt);
    if (Number.isNaN(observedAt.getTime())) return null;
    return {
      observedAt,
      ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
      ...(parsed.data.remaining !== undefined ? { remaining: parsed.data.remaining } : {}),
      ...(parsed.data.window !== undefined ? { window: parsed.data.window } : {}),
    };
  }

  async setProviderQuota(observation: ProviderQuotaObservation): Promise<void> {
    await this.write(
      QUOTA_KEY,
      {
        ...(observation.limit !== undefined ? { limit: observation.limit } : {}),
        ...(observation.remaining !== undefined ? { remaining: observation.remaining } : {}),
        ...(observation.window !== undefined ? { window: observation.window } : {}),
        observedAt: observation.observedAt.toISOString(),
      },
      'SPEC-008 BR-008-19: the provider-reported quota, as of its last response',
    );
  }

  async clearProviderQuota(): Promise<void> {
    await this.db.delete(runtimeState).where(eq(runtimeState.key, QUOTA_KEY));
  }

  async getMarker(name: QuoteMarker): Promise<string | null> {
    const parsed = markerSchema.safeParse(await this.read(markerKey(name)));
    return parsed.success ? parsed.data.value : null;
  }

  async setMarker(name: QuoteMarker, value: string): Promise<void> {
    await this.write(markerKey(name), { value }, `SPEC-008 (#271): last ${name}`);
  }
}

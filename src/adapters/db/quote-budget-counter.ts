import { and, gte, lte, sql } from 'drizzle-orm';
import type { Database } from '@/db/client';
import { quoteBudgetDaily } from '@/db/schema/market';
import type { BusinessDate } from '@/core/shared/clock';
import type { BudgetCounterPort, BudgetKind, BudgetUsage } from '@/core/quotes/ports';

/**
 * SPEC-008 BR-008-19/20/21 — the provider-wide request counter, one row per
 * `(date, kind)` in `quote_budget_daily`, summed over the rolling window.
 * Shared, process-wide, no personal data (see shared-tables.ts for the
 * BR-003-06 reasoning); no `withTenant`.
 *
 * `quote_budget_usage` (the calendar-month counter) is no longer read or
 * written (#271). It stays as a table: a rolled-back image still writes it
 * (AR-69, expand/contract).
 */
export class DrizzleQuoteBudgetCounter implements BudgetCounterPort {
  constructor(private readonly db: Database) {}

  async usageBetween(from: BusinessDate, to: BusinessDate): Promise<BudgetUsage> {
    const rows = await this.db
      .select({
        kind: quoteBudgetDaily.kind,
        total: sql<string>`COALESCE(SUM(${quoteBudgetDaily.count}), 0)`,
      })
      .from(quoteBudgetDaily)
      .where(and(gte(quoteBudgetDaily.date, from), lte(quoteBudgetDaily.date, to)))
      .groupBy(quoteBudgetDaily.kind);

    const sumOf = (kind: BudgetKind): number =>
      Number(rows.find((r) => r.kind === kind)?.total ?? 0);
    return { scheduled: sumOf('scheduled'), ondemand: sumOf('ondemand') };
  }

  /**
   * AR-19: a single atomic `INSERT ... ON CONFLICT DO UPDATE SET count =
   * count + 1` — the increment happens in the database, not "read then
   * write" in application code, so two concurrent requests (a scheduled poll
   * and an on-demand lookup landing at the same instant) can never lose one
   * to a race.
   */
  async increment(date: BusinessDate, kind: BudgetKind): Promise<void> {
    await this.db
      .insert(quoteBudgetDaily)
      .values({ date, kind, count: 1 })
      .onConflictDoUpdate({
        target: [quoteBudgetDaily.date, quoteBudgetDaily.kind],
        set: { count: sql`${quoteBudgetDaily.count} + 1`, updatedAt: new Date() },
      });
  }
}

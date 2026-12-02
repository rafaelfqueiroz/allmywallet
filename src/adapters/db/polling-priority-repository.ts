import { and, eq, inArray, sql } from 'drizzle-orm';
import { db as globalDb, type Database } from '@/db/client';
import { withEachTenant } from '@/db/tenant';
import { users } from '@/db/schema/users';
import { positions } from '@/db/schema/positions';
import { opportunityRules } from '@/db/schema/opportunity';
import { latestQuotes, priceQuotes } from '@/db/schema/market';
import { Money } from '@/core/shared/money';
import { UserId } from '@/core/shared/ids';
import type { Asset, PollingPriorityInput, PollingPriorityPort } from '@/core/quotes/ports';

/**
 * SPEC-008 BR-008-22 — the facts the intraday ranking needs, gathered across
 * every tenant: whether anyone watches the asset (an active, unmuted
 * `opportunity_rules` row, SPEC-018) and its position market value summed over
 * all of them.
 *
 * `positions` and `opportunity_rules` are tenant-scoped and `FORCE`-RLS'd, so
 * they are read the way `DrizzleHeldAssetsRepository` reads positions:
 * tenants enumerated from `users`, then one `withEachTenant` transaction
 * (AR-11) — a fact being *gathered*, nothing written. `latest_quotes` and
 * `price_quotes` are shared (AR-15) and read once, outside any tenant.
 *
 * **Which price.** The latest official close (BR-008-22 "position market
 * value" is ranked on the stable price, so the set does not churn mid-day); an
 * asset with no close yet falls back to its intraday quote, and one nothing
 * prices has a `null` value and ranks last. Money is `Money`/decimal
 * throughout (AR-06); nothing here becomes a JS number.
 */
export class DrizzlePollingPriorityRepository implements PollingPriorityPort {
  constructor(private readonly database: Database = globalDb) {}

  async describe(assets: readonly Asset[]): Promise<readonly PollingPriorityInput[]> {
    if (assets.length === 0) return [];
    const ids = assets.map((asset) => asset.id);

    const tenants = await this.database.select({ id: users.id }).from(users);
    const perTenant = await withEachTenant(
      tenants.map((tenant) => UserId.of(tenant.id)),
      async (tx) => {
        const held = await tx
          .select({ assetId: positions.assetId, quantity: positions.quantity })
          .from(positions)
          .where(and(inArray(positions.assetId, ids), sql`${positions.quantity} > 0`));
        const watched = await tx
          .select({ assetId: opportunityRules.assetId })
          .from(opportunityRules)
          .where(
            and(
              inArray(opportunityRules.assetId, ids),
              eq(opportunityRules.active, true),
              eq(opportunityRules.muted, false),
            ),
          );
        return { held, watched };
      },
      this.database,
    );

    const watchedIds = new Set<string>();
    const valueByAsset = new Map<string, Money>();
    // Quantities kept in their decimal string form; the product with the price is
    // formed below through `Money.times`, never a JS number.
    const heldQuantities = new Map<string, string[]>();
    for (const tenant of perTenant) {
      for (const row of tenant.watched) watchedIds.add(row.assetId);
      for (const row of tenant.held) {
        const list = heldQuantities.get(row.assetId) ?? [];
        list.push(row.quantity.toString());
        heldQuantities.set(row.assetId, list);
      }
    }

    const quotes = await this.database
      .select({
        assetId: latestQuotes.assetId,
        price: latestQuotes.price,
        quotedAt: latestQuotes.quotedAt,
      })
      .from(latestQuotes)
      .where(inArray(latestQuotes.assetId, ids));
    const closes = await this.database
      .selectDistinctOn([priceQuotes.assetId], {
        assetId: priceQuotes.assetId,
        date: priceQuotes.date,
        close: priceQuotes.close,
      })
      .from(priceQuotes)
      .where(inArray(priceQuotes.assetId, ids))
      .orderBy(priceQuotes.assetId, sql`${priceQuotes.date} DESC`);

    const closeByAsset = new Map(closes.map((row) => [row.assetId, row]));
    const quoteByAsset = new Map(quotes.map((row) => [row.assetId, row]));

    for (const [assetId, quantities] of heldQuantities) {
      const price = this.unitPrice(quoteByAsset.get(assetId), closeByAsset.get(assetId));
      if (price === null) continue;
      let total = Money.zero();
      for (const quantity of quantities) total = total.plus(price.times(quantity));
      valueByAsset.set(assetId, total);
    }

    return assets.map((asset) => ({
      assetId: asset.id,
      code: asset.code,
      watched: watchedIds.has(asset.id),
      marketValue: valueByAsset.get(asset.id) ?? null,
    }));
  }

  /**
   * The last official close; the intraday quote only for an asset that has no
   * close at all yet. A ranking by intraday value would reorder the set as the
   * day's prices move, swapping assets in and out of it mid-session; the close
   * is the one price that does not change until the next day's file.
   */
  private unitPrice(
    quote: { price: Money; quotedAt: Date } | undefined,
    close: { date: string; close: Money } | undefined,
  ): Money | null {
    return close?.close ?? quote?.price ?? null;
  }
}

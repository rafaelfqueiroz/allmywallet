import { businessDateInSaoPaulo, type BusinessDate } from '@/core/shared/clock';

/**
 * SPEC-008 BR-008-24/BR-008-09 (#271): which of two prices an asset shows — its
 * intraday quote or its latest official close. The same rule valuation applies
 * (`core/valuation/listed.ts`), so a read path outside valuation cannot
 * disagree with the figure on the page: the intraday quote wins only when it
 * is from a **later** São Paulo day than the close; on the same day the
 * official close supersedes it.
 *
 * An asset outside the intraday set keeps an old intraday quote while COTAHIST
 * keeps publishing its close, which is exactly the case this exists for.
 *
 * `true` when the official close is the price shown. With no close at all there
 * is nothing to supersede the quote; with no quote the close is all there is.
 */
export function officialCloseIsShown(
  quotedAt: Date | null,
  closeDate: BusinessDate | null,
): boolean {
  if (closeDate === null) return false;
  if (quotedAt === null) return true;
  return businessDateInSaoPaulo(quotedAt) <= closeDate;
}

/**
 * SPEC-008 BR-008-24 (#271): whether the scope's newest official close is on a
 * **later** São Paulo day than its newest intraday quote — the header then names
 * the close tier instead of an older intraday stamp. Stricter than
 * `officialCloseIsShown`: on the same day the quote's own instant is still the
 * more informative stamp, so it stays.
 */
export function officialCloseIsNewerThanQuote(
  quotedAt: Date | null,
  closeDate: BusinessDate | null,
): boolean {
  if (closeDate === null) return false;
  if (quotedAt === null) return true;
  return businessDateInSaoPaulo(quotedAt) < closeDate;
}

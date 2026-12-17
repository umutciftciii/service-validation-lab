import { isoDayRangeBounds, orderIsoDayRange, type IsoDay } from '@taktic/shared';
import type { PackagePurchase, PackagePurchaseStatus } from './api';
import { matchesSearch, readSearchTerm } from './panel-search';

/**
 * The package history's filter (U-11), read from the address. The screen and
 * its CSV download both go through here, so the file holds exactly the rows
 * on screen.
 */
export const PURCHASE_STATUSES: readonly PackagePurchaseStatus[] = [
  'PAID',
  'PENDING',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
  'REFUNDED',
];

export type PurchaseFilter = {
  q: string;
  status: PackagePurchaseStatus | null;
  from: IsoDay | null;
  to: IsoDay | null;
};

export type PurchaseFilterQuery = { q?: string | string[]; durum?: string | string[]; bas?: string | string[]; son?: string | string[] };

/** Anything that is not one of the values the form offers is no filter at all. */
export function readPurchaseFilter(query: PurchaseFilterQuery): PurchaseFilter {
  return {
    q: readSearchTerm(query.q),
    status: PURCHASE_STATUSES.find((status) => status === query.durum) ?? null,
    ...orderIsoDayRange(query.bas, query.son),
  };
}

export function isPurchaseFilterActive(filter: PurchaseFilter): boolean {
  return Boolean(filter.q || filter.status || filter.from || filter.to);
}

/** Newest first, as the screen lists them. Days are whole days in Istanbul. */
export function filterPurchases(purchases: readonly PackagePurchase[], filter: PurchaseFilter): PackagePurchase[] {
  const { gte, lt } = isoDayRangeBounds(filter.from, filter.to);
  return [...purchases]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter((purchase) => {
      if (filter.status && purchase.status !== filter.status) return false;
      const at = Date.parse(purchase.createdAt);
      if (gte && at < gte.getTime()) return false;
      if (lt && at >= lt.getTime()) return false;
      return (
        !filter.q ||
        matchesSearch(filter.q, [purchase.packageNameSnapshot, purchase.purchaseNumber, purchase.mockPaymentReference])
      );
    });
}

export function purchaseFilterQuery(filter: PurchaseFilter): string {
  const query = new URLSearchParams();
  if (filter.q) query.set('q', filter.q);
  if (filter.status) query.set('durum', filter.status);
  if (filter.from) query.set('bas', filter.from);
  if (filter.to) query.set('son', filter.to);
  const text = query.toString();
  return text ? `?${text}` : '';
}

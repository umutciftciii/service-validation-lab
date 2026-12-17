import { todayIsoDay } from '@taktic/shared';
import { NextResponse } from 'next/server';
import {
  ApiError,
  apiFetch,
  formatDateTime,
  formatMinorAsInput,
  statusLabel,
  type PackagePurchase,
} from '../../../../../lib/api';
import { toCsv } from '../../../../../lib/csv';
import { filterPurchases, readPurchaseFilter } from '../../../../../lib/purchase-filter';
import { purchaseCreditHoldView } from '../credit-limit';

export const dynamic = 'force-dynamic';

/**
 * The package history as a CSV file — the rows the screen shows under the same
 * filter. The API decides whose purchases these are; this only writes them
 * down. It is a list of purchases, not an invoice, and no column says otherwise.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let purchases: PackagePurchase[];
  try {
    purchases = await apiFetch<PackagePurchase[]>(`/providers/${encodeURIComponent(id)}/package-purchases`);
  } catch (error) {
    // The same "not yours" and "not there" the screen answers with its 404.
    const status = error instanceof ApiError ? error.status : 502;
    if (status === 401) return plain('Oturum açmanız gerekiyor.', 401);
    if (status === 400 || status === 403 || status === 404) return plain('Kayıt bulunamadı.', 404);
    return plain('Dosya şu anda hazırlanamadı. Birazdan yeniden deneyin.', 502);
  }

  const filter = readPurchaseFilter(Object.fromEntries(new URL(request.url).searchParams));
  const rows = filterPurchases(purchases, filter).map((purchase) => [
    purchase.purchaseNumber ?? purchase.mockPaymentReference ?? '',
    formatDateTime(purchase.createdAt),
    purchase.packageNameSnapshot,
    purchase.creditAmountSnapshot,
    formatMinorAsInput(purchase.priceAmountSnapshot).replace('.', ','),
    purchase.currencySnapshot,
    purchaseCreditHoldView(purchase)?.label ?? statusLabel(purchase.status),
    purchase.paidAt ? formatDateTime(purchase.paidAt) : '',
  ]);

  return new NextResponse(
    toCsv([['Referans no', 'Tarih', 'Paket', 'Kredi', 'Tutar', 'Para birimi', 'Durum', 'Ödeme tarihi'], ...rows]),
    {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="taktic-paket-gecmisi-${todayIsoDay()}.csv"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}

function plain(text: string, status: number) {
  return new NextResponse(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

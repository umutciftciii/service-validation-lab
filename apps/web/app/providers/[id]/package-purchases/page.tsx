import { redirect } from 'next/navigation';
import { purchaseCreditHoldView } from './credit-limit';
import Link from 'next/link';
import {
  apiFetch,
  fetchOrNotFound,
  getCurrentUser,
  PackagePurchase,
  ProviderCredits,
  statusLabel,
  formatPrice,
  formatDate,
  formatTime,
} from '../../../../lib/api';
import {
  filterPurchases,
  isPurchaseFilterActive,
  purchaseFilterQuery,
  PURCHASE_STATUSES,
  readPurchaseFilter,
  type PurchaseFilterQuery,
} from '../../../../lib/purchase-filter';
import { ProviderShell } from '../../provider-shell';
import { providerStatusBadgeClass } from '../../provider-ui';
import { privatePageMetadata } from '../../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Paket geçmişim');

type ProviderPackagePurchasesPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<PurchaseFilterQuery>;
};

export default async function ProviderPackagePurchasesPage({
  params,
  searchParams,
}: ProviderPackagePurchasesPageProps) {
  const { id } = await params;
  const filter = readPurchaseFilter(await searchParams);
  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?redirectTo=/providers/${id}/package-purchases`);
  }

  const [purchasesResult, creditsResult] = await Promise.allSettled([
    apiFetch<PackagePurchase[]>(`/providers/${id}/package-purchases`),
    apiFetch<ProviderCredits>(`/providers/${id}/credits`),
  ]);

  /*
   * The two halves are settled separately because they matter differently: the
   * purchases are the screen, and the credit balance is a box beside it that is
   * simply not drawn when it cannot be read.
   *
   * The purchases' failure now goes through the same mapper as every other
   * provider-scoped screen. It used to be rethrown as-is, so a 403 from
   * ProviderAccessGuard — another provider's id, or one that names nothing —
   * surfaced as the generic error boundary instead of the shared 404.
   */
  const purchases = await fetchOrNotFound(async () => {
    if (purchasesResult.status === 'rejected') {
      throw purchasesResult.reason;
    }
    return purchasesResult.value;
  });

  const credits = creditsResult.status === 'fulfilled' ? creditsResult.value : null;

  const allPurchases = purchases;
  const filteredPurchases = filterPurchases(purchases, filter);
  const filtering = isPurchaseFilterActive(filter);

  const paidPurchases = allPurchases.filter((p) => p.status === 'PAID');
  const totalCreditsLoaded = paidPurchases.reduce((sum, p) => sum + p.creditAmountSnapshot, 0);

  const spendByCurrency = paidPurchases.reduce<Record<string, number>>((acc, p) => {
    const cur = p.currencySnapshot || 'TRY';
    acc[cur] = (acc[cur] ?? 0) + p.priceAmountSnapshot;
    return acc;
  }, {});
  const currencyEntries = Object.entries(spendByCurrency);
  const totalSpendDisplay =
    currencyEntries.length === 0
      ? formatPrice(0)
      : currencyEntries.length === 1
        ? formatPrice(currencyEntries[0]![1], currencyEntries[0]![0])
        : 'Çoklu para birimi';
  const totalSpendHint =
    currencyEntries.length > 1
      ? currencyEntries.map(([cur, amount]) => formatPrice(amount, cur)).join(' · ')
      : paidPurchases.length === 0
        ? 'Ödenmiş satın alma yok'
        : 'Ödenmiş paketler toplamı';

  return (
    <ProviderShell user={user} providerId={id} active="packages">
      <p className="pdash-crumbs">
        <Link href="/providers/me">Panelim</Link>
        <span aria-hidden="true">/</span>
        <span>Paket Geçmişim</span>
      </p>

      <header
        className="pdash-page-head"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <h1 className="pdash-page-title">Paket Satın Alma Geçmişi</h1>
          <p className="pdash-page-sub">
            Önceki paket satın alımlarınızı ve ödeme detaylarınızı buradan görüntüleyin.
          </p>
        </div>
        {filteredPurchases.length > 0 ? (
          // A plain link, not next/link: the target is a file, not a screen.
          <a
            className="pdash-btn pdash-btn-secondary"
            href={`/providers/${id}/package-purchases/disa-aktar${purchaseFilterQuery(filter)}`}
            download
            data-testid="purchases-export"
          >
            <span aria-hidden="true">⬇</span> {filtering ? 'Listeyi indir (CSV)' : 'Tümünü indir (CSV)'}
          </a>
        ) : null}
      </header>

      <section className="pdash-stat-grid" aria-label="Paket geçmişi özetleri">
        <div className="pdash-stat-card">
          <span className="pdash-stat-label">Toplam Harcama</span>
          <span className="pdash-stat-value">{totalSpendDisplay}</span>
          <span className="pdash-stat-hint">{totalSpendHint}</span>
        </div>
        {credits ? (
          <div className="pdash-stat-card">
            <span className="pdash-stat-label">Mevcut Kredi</span>
            <span className="pdash-stat-value">{credits.balance}</span>
            <span className="pdash-stat-hint">Kullanılabilir durumda</span>
          </div>
        ) : null}
        <div className="pdash-stat-card">
          <span className="pdash-stat-label">Toplam Yüklenen Kredi</span>
          <span className="pdash-stat-value">{totalCreditsLoaded}</span>
          <span className="pdash-stat-hint">Ödenmiş paketlerden gelen toplam</span>
        </div>
      </section>

      <form className="pdash-filters" method="get" role="search" aria-label="Paket geçmişi filtreleri">
        <label className="pdash-filter-field">
          <span>Ara</span>
          <input type="search" name="q" defaultValue={filter.q} placeholder="Referans no veya paket" />
        </label>
        <label className="pdash-filter-field">
          <span>Durum</span>
          <select name="durum" defaultValue={filter.status ?? ''}>
            <option value="">Tümü</option>
            {PURCHASE_STATUSES.map((status) => (
              <option key={status} value={status}>
                {statusLabel(status)}
              </option>
            ))}
          </select>
        </label>
        <label className="pdash-filter-field">
          <span>Başlangıç</span>
          <input type="date" name="bas" defaultValue={filter.from ?? ''} />
        </label>
        <label className="pdash-filter-field">
          <span>Bitiş</span>
          <input type="date" name="son" defaultValue={filter.to ?? ''} />
        </label>
        <div className="pdash-filter-actions">
          {filtering ? (
            <Link className="pdash-btn pdash-btn-secondary pdash-btn-sm" href={`/providers/${id}/package-purchases`}>
              Temizle
            </Link>
          ) : null}
          <button className="pdash-btn pdash-btn-primary pdash-btn-sm" type="submit">
            Filtrele
          </button>
        </div>
      </form>

      {allPurchases.length === 0 ? (
        <div className="pdash-empty">
          <h3>Henüz paket satın alma geçmişiniz yok</h3>
          <p>Paket satın aldığınızda işlemler burada listelenecek.</p>
          <Link className="pdash-btn pdash-btn-primary" href={`/providers/${id}/credits`}>
            Kredilerim &amp; Paketler
          </Link>
        </div>
      ) : (
        <section className="pdash-table-card">
          <div className="pdash-table-scroll" role="region" aria-label="Satın almalar tablosu" tabIndex={0}>
            <table className="pdash-table">
              <thead>
                <tr>
                  <th>Tarih</th>
                  <th>Paket Detayı</th>
                  <th>Referans No</th>
                  <th>Durum</th>
                  <th>Tutar</th>
                  <th style={{ textAlign: 'right' }}>İşlem</th>
                </tr>
              </thead>
              <tbody>
                {filteredPurchases.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      style={{ textAlign: 'center', color: 'var(--muted)', padding: 32 }}
                    >
                      Bu filtreye uyan satın alma yok.
                    </td>
                  </tr>
                ) : (
                  filteredPurchases.map((purchase) => {
                    const { date, time } = splitDateAndTime(purchase.createdAt);
                    const ref =
                      purchase.purchaseNumber ??
                      purchase.mockPaymentReference ??
                      '—';
                    const held = purchaseCreditHoldView(purchase);
                    return (
                      <tr key={purchase.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{date}</div>
                          <div style={{ color: 'var(--muted)', fontSize: 12 }}>{time}</div>
                        </td>
                        <td>
                          <div style={{ fontWeight: 700 }}>{purchase.packageNameSnapshot}</div>
                          <div style={{ color: 'var(--muted)', fontSize: 12 }}>
                            {purchase.creditAmountSnapshot} Kredi
                          </div>
                        </td>
                        <td style={{ fontFamily: 'monospace', fontSize: 12.5 }}>{ref}</td>
                        <td>
                          <span
                            className={providerStatusBadgeClass(purchase.status)}
                            data-testid={held ? 'purchase-credit-hold-status' : undefined}
                          >
                            {held ? held.label : statusLabel(purchase.status)}
                          </span>
                        </td>
                        <td style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                          {formatPrice(purchase.priceAmountSnapshot, purchase.currencySnapshot)}
                        </td>
                        <td>
                          <div
                            className="pdash-actions"
                            style={{ justifyContent: 'flex-end' }}
                          >
                            {purchase.status === 'PENDING' && !held ? (
                              <Link
                                className="pdash-btn pdash-btn-primary pdash-btn-sm"
                                href={`/providers/${id}/package-purchases/${purchase.id}/checkout`}
                              >
                                Ödemeye Devam Et
                              </Link>
                            ) : null}
                            <Link
                              className="pdash-btn pdash-btn-ghost pdash-btn-sm"
                              href={`/providers/${id}/package-purchases/${purchase.id}`}
                            >
                              Detay
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <div
            style={{
              padding: '12px 18px',
              borderTop: '1px solid var(--border-2)',
              color: 'var(--muted)',
              fontSize: 13,
            }}
          >
            {filtering
              ? `${allPurchases.length} kayıttan ${filteredPurchases.length} tanesi gösteriliyor`
              : `${allPurchases.length} kayıt`}
          </div>
        </section>
      )}
    </ProviderShell>
  );
}

function splitDateAndTime(iso: string): { date: string; time: string } {
  return {
    date: formatDate(iso),
    time: formatTime(iso),
  };
}

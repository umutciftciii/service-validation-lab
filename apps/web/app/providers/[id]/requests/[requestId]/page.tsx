import { redirect } from 'next/navigation';
import Link from 'next/link';
import {
  apiFetch,
  fetchOrNotFound,
  getCurrentUser,
  type OfferCostPreview,
  ProviderRequestDetail,
  RequestQualityBreakdownComponent,
  formatPrice,
  formatDate,
  formatDateRange,
  formatDateTime,
  qualityLabel,
  orderedQualityBreakdown,
  qualityBreakdownDetail,
  qualityBreakdownLabel,
  qualityBreakdownStatus,
  urgencyLabel,
  getRefundPolicy,
} from '../../../../../lib/api';
import { ProviderShell } from '../../../provider-shell';
import { readCreditBalance } from '../../../provider-data';
import {
  providerOfferStatusLabel,
  providerStatusBadgeClass,
  providerRefundBadgeClass,
  formatBudgetRange,
} from '../../../provider-ui';
import { createOfferAction } from './actions';
import { OfferCostPanel } from '../../vitrin/talepler/[leadId]/offer-cost-panel';
import { OfferPriceField } from '../../../offer-price-field';
import { OfferScheduleFields, OfferScheduleNotice } from '../../../offer-schedule-fields';
import { OfferSubmitRefusalNotice } from '../../../offer-submit-refusal';
import { ReportDialog } from './report-dialog';
import { DeliveryModeBadge } from '../../../../request-fields/delivery-mode-badge';
import { DistrictWideLocationTag } from '../../../../request-fields/district-wide-location-tag';
import { DiscardOfferDraft, OfferFormDraft } from '../../../offer-form-draft';
import { privatePageMetadata } from '../../../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Talep detayı');

type ProviderRequestDetailPageProps = {
  params: Promise<{ id: string; requestId: string }>;
  searchParams: Promise<{
    offerError?: string;
    shownCost?: string;
    currentCost?: string;
    reported?: string;
    reportError?: string;
  }>;
};

export default async function ProviderRequestDetailPage({
  params,
  searchParams,
}: ProviderRequestDetailPageProps) {
  const { id, requestId } = await params;
  const { offerError, shownCost, currentCost, reported, reportError } = await searchParams;
  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?redirectTo=/providers/${id}/requests/${requestId}`);
  }

  // A request that does not exist, is not open, is unverified while the phone
  // gate is on, or sits outside this provider's categories and service areas
  // all come back as one indistinguishable 404 — so a provider cannot probe for
  // requests it may not see, and none of those cases reaches the error boundary.
  const request = await fetchOrNotFound(() =>
    apiFetch<ProviderRequestDetail>(`/providers/${id}/requests/${requestId}`),
  );
  const creditBalance = request.providerCreditBalance ?? 0;
  // The cost comes from the request's category. When it is null the category is
  // inactive or unpriced, and offering is impossible.
  const offerCreditCost = request.offerCreditCost;
  const canOffer = request.canOffer;
  /*
   * What would really pay for this offer, asked of the API rather than guessed
   * from the balance: a provider with quota or an unlimited period may offer
   * with no credit at all. When it cannot be read the form stays usable and
   * the API decides on submit, as it always does.
   */
  const costPreview =
    canOffer && !request.existingOffer ? await readOfferCost(id, requestId) : null;
  const expectedCreditCost = costPreview?.creditCost ?? offerCreditCost;
  const offerBlocked =
    costPreview?.kind === 'INSUFFICIENT_CREDITS' || costPreview?.kind === 'DAILY_LIMIT';
  // Only a one-time credit moves the balance.
  const spendsCredits =
    !costPreview || costPreview.kind === 'CREDITS' || costPreview.kind === 'INSUFFICIENT_CREDITS';
  // The detail payload already carries the balance for an approved provider;
  // the credits route is only consulted when it does not.
  const sidebarBalance = request.providerCreditBalance ?? (await readCreditBalance(id));
  /*
   * The current window, because this form is about the offer the provider is
   * about to create — and that offer will be created with exactly this window
   * and snapshot it. An offer that already exists is described by its own
   * snapshot instead; see the offer detail screen.
   */
  const refundPolicy = await getRefundPolicy();
  const justReported = reported === '1';

  return (
    <ProviderShell
      user={user}
      providerId={id}
      active="requests"
      creditBalance={sidebarBalance}
    >
      <nav className="pdash-crumbs" aria-label="Breadcrumb">
        <Link href="/providers/me">Panelim</Link>
        <span aria-hidden="true">/</span>
        <Link href={`/providers/${id}/requests`}>Uygun Talepler</Link>
        <span aria-hidden="true">/</span>
        <span>{request.category.name}</span>
      </nav>

      <div className="split">
        <div className="split-main">
          <div className="inline-actions" style={{ marginBottom: 12 }}>
            <span className="tag tag-accent">
              Kalite {request.qualityScore}/100 · {qualityLabel(request.qualityLabel)}
            </span>
            {request.urgency ? (
              <span className="tag tag-neutral">{urgencyLabel(request.urgency)}</span>
            ) : null}
            {/*
              The provider's own report, or the way to make one. Only this
              provider's: the API scopes `myReport` to the caller, and nothing
              here says whether anybody else reported the request.
            */}
            <span style={{ marginLeft: 'auto' }}>
              {request.myReport ? (
                <span
                  className="tag tag-neutral"
                  // One element carries the test id: the notice below takes it
                  // over on the round-trip right after reporting.
                  data-testid={justReported ? undefined : 'report-received'}
                >
                  Bildiriminiz alındı · {formatDateTime(request.myReport.createdAt)}
                </span>
              ) : (
                <ReportDialog providerId={id} requestId={requestId} />
              )}
            </span>
          </div>

          {justReported ? (
            <div className="pdash-notice" role="status" data-testid="report-received">
              Bildiriminiz alındı, ekibimiz inceleyecek.
            </div>
          ) : null}
          {reportError === 'exists' ? (
            <div className="pdash-notice pdash-notice-warn" role="alert">
              Bu talebi zaten bildirdiniz.
            </div>
          ) : null}
          {reportError === 'limit' ? (
            <div className="pdash-notice pdash-notice-warn" role="alert">
              Günlük bildirim sınırına ulaştınız.
            </div>
          ) : null}

          <h1 className="pdash-page-title">
            {request.category.name}
            {request.district ? ` · ${request.district}` : ''}
          </h1>
          <p className="pdash-page-sub">
            <DeliveryModeBadge request={request} />{' '}
            {request.city}/{request.district}
            {request.neighborhood ? `/${request.neighborhood}` : ''}{' '}
            <DistrictWideLocationTag request={request} /> ·{' '}
            {formatDateTime(request.submittedAt)}
          </p>

          <hr className="hr" />

          <section className="pdash-detail-card" style={{ border: 0, padding: 0 }}>
            <h2>Müşteri açıklaması</h2>
            <p style={{ whiteSpace: 'pre-wrap', margin: 0, fontSize: 14 }}>
              {request.description ?? 'Müşteri ek açıklama yazmadı.'}
            </p>
            {request.hasAddressNote ? (
              <p className="pdash-card-sub" data-testid="address-note-withheld">
                Müşteri bir adres notu bıraktı. Not, teklifiniz kabul edilirse açılır.
              </p>
            ) : null}
          </section>

          {request.answers.length > 0 ? (
            <section className="pdash-table-card" style={{ marginTop: 24 }}>
              <div className="pdash-table-head">
                <h2>Kategori soruları</h2>
              </div>
              <div className="pdash-table-scroll" role="region" aria-label="Talep bilgileri tablosu" tabIndex={0}>
                <table className="pdash-table">
                  <tbody>
                    {request.answers.map((answer) => (
                      <tr key={answer.id}>
                        <th scope="row" style={{ width: 200, borderBottom: '1px solid var(--color-divider)' }}>
                          {answer.questionLabel}
                        </th>
                        <td>{formatValue(answer.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          <section className="metric-strip" aria-label="Talep künyesi">
            <div className="metric-cell">
              <span className="metric-label">Bütçe</span>
              <span className="metric-value" style={{ fontSize: 20 }}>
                {formatBudgetRange(request.budgetMin, request.budgetMax, (n) => formatPrice(n))}
              </span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Tercih edilen tarih</span>
              <span className="metric-value" style={{ fontSize: 20 }} data-testid="request-preferred-range">
                {request.preferredDate
                  ? formatDateRange(request.preferredDate, request.preferredDateEnd)
                  : '—'}
              </span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Yanıtlanan soru</span>
              <span className="metric-value" style={{ fontSize: 20 }}>
                {request.answers.length}
              </span>
            </div>
            <div className="metric-cell">
              <span className="metric-label">Teklif kredisi</span>
              <span className="metric-value" style={{ fontSize: 20 }}>
                {canOffer && offerCreditCost !== null ? offerCreditCost : '—'}
              </span>
            </div>
          </section>

          <section className="pdash-table-card">
            <div className="pdash-table-head">
              <h2>Kalite kırılımı</h2>
            </div>
            <div className="pdash-table-scroll" role="region" aria-label="Talep bilgileri tablosu" tabIndex={0}>
              <table className="pdash-table">
                <thead>
                  <tr>
                    <th>Bileşen</th>
                    <th>Puan</th>
                    <th>Maks.</th>
                    <th>Durum</th>
                    <th>Ayrıntı</th>
                  </tr>
                </thead>
                <tbody>{renderBreakdownRows(request.qualityScoreBreakdown)}</tbody>
              </table>
            </div>
          </section>
        </div>

        <aside className="split-rail" aria-label="Teklif">
          <section className="pdash-detail-card">
            <div className="pdash-card-head">
              <h2 style={{ border: 0, padding: 0 }}>Teklif Ver</h2>
              {canOffer && offerCreditCost !== null ? (
                <span className="tag tag-accent">{offerCreditCost} kredi</span>
              ) : null}
            </div>

            {canOffer && offerCreditCost !== null && spendsCredits ? (
              <p className="pdash-card-sub">
                Bu teklif <strong data-testid="offer-credit-cost">{offerCreditCost}</strong> kredi
                kullanır. Bakiyen{' '}
                <strong data-testid="provider-credit-balance">{creditBalance}</strong>.
              </p>
            ) : costPreview ? (
              <OfferCostPanel preview={costPreview} />
            ) : (
              <p className="pdash-card-sub">
                Mevcut kredi: <strong>{creditBalance}</strong>
              </p>
            )}

            {offerError === 'costChanged' ? (
              <div className="pdash-notice pdash-notice-warn" role="alert">
                <span>
                  <strong>Teklif gönderilmedi, kredi düşülmedi.</strong> Bu kategorinin teklif
                  maliyeti siz formu doldururken güncellendi
                  {shownCost ? <> (gördüğünüz: {shownCost} kredi)</> : null}. Güncel maliyet{' '}
                  <strong>{currentCost ?? offerCreditCost}</strong> kredi. Devam etmek isterseniz
                  formu tekrar gönderin.
                </span>
              </div>
            ) : null}

            {offerError === 'priceUnset' ? (
              <div className="pdash-notice pdash-notice-error" role="alert">
                <span>
                  <strong>Teklif gönderilmedi, kredi düşülmedi.</strong> Bu kategori için teklif
                  kredisi tanımlı değil.
                </span>
              </div>
            ) : null}

            <OfferScheduleNotice code={offerError} />
            <OfferSubmitRefusalNotice code={offerError} />

            {offerError === 'categoryInactive' ? (
              <div className="pdash-notice pdash-notice-error" role="alert">
                <span>
                  <strong>Teklif gönderilmedi, kredi düşülmedi.</strong> Bu kategori pasif duruma
                  alındı; yeni teklif verilemez.
                </span>
              </div>
            ) : null}

            {!canOffer ? (
              <div className="pdash-notice pdash-notice-error">
                {request.offerBlockedReason === 'CATEGORY_INACTIVE'
                  ? 'Bu kategori pasif durumda. Bu talebe yeni teklif verilemez.'
                  : 'Bu kategori için teklif kredisi tanımlı değil. Teklif verilemez; yönetim ekibiyle iletişime geçin.'}
              </div>
            ) : null}

            {request.existingOffer ? (
              <>
                <dl className="cdash-meta-list">
                  <dt>Teklifin</dt>
                  <dd>
                    <strong>{formatPrice(request.existingOffer.priceAmount)}</strong>{' '}
                    <span className={providerStatusBadgeClass(request.existingOffer.status)}>
                      {providerOfferStatusLabel(request.existingOffer.status)}
                    </span>
                  </dd>
                  <dt>Gönderim</dt>
                  <dd>{formatDateTime(request.existingOffer.submittedAt)}</dd>
                  <dt>Kullanılan kredi</dt>
                  <dd>{request.existingOffer.creditCost}</dd>
                  <dt>Kredi iadesi</dt>
                  <dd>
                    {request.existingOffer.creditRefundedAt
                      ? formatDateTime(request.existingOffer.creditRefundedAt)
                      : 'Yok'}
                  </dd>
                  {/* Omitted for an offer from before the policy: it has no
                      standing under this rule to report. */}
                  {request.existingOffer.refundEligibility.policyStatus ? (
                    <>
                      <dt>İade durumu</dt>
                      <dd>
                        <span
                          className={providerRefundBadgeClass(
                            request.existingOffer.refundEligibility.policyStatus,
                          )}
                        >
                          {request.existingOffer.refundEligibility.policyStatusLabel}
                        </span>
                      </dd>
                    </>
                  ) : null}
                </dl>

                {request.existingOffer.closureNotice ? (
                  <div className="pdash-notice" data-testid="offer-closure-notice">
                    {request.existingOffer.closureNotice}
                  </div>
                ) : (
                  <div className="pdash-notice">
                    Bu talebe daha önce teklif gönderdiniz. Aynı talebe yeniden teklif verilemez.
                  </div>
                )}

                <DiscardOfferDraft providerId={id} requestId={requestId} />

                <div className="pdash-actions">
                  <Link
                    className="pdash-btn pdash-btn-primary"
                    href={`/providers/${id}/offers/${request.existingOffer.id}`}
                  >
                    Teklif Detayını Gör
                  </Link>
                  <Link className="pdash-btn pdash-btn-secondary" href={`/providers/${id}/offers`}>
                    Tekliflerime Git
                  </Link>
                </div>
              </>
            ) : !canOffer ? null : (
              <form action={createOfferAction} className="pdash-form">
                <input type="hidden" name="providerId" value={id} />
                <input type="hidden" name="requestId" value={requestId} />
                {/*
                  The cost this page rendered. The API compares it for equality
                  against the live category price inside the offer transaction and
                  refuses the submit if they differ, so the provider is never
                  charged a price they did not see. It never sets the charge.
                */}
                <input type="hidden" name="expectedCreditCost" value={expectedCreditCost ?? ''} />
                {/* B-04: what was typed comes back after a refused submit. */}
                <OfferFormDraft providerId={id} requestId={requestId} restore={Boolean(offerError)} />

                <OfferPriceField />

                <div className="pdash-form-grid">
                  <label className="pdash-form-row">
                    <span>Para birimi</span>
                    <input name="currency" defaultValue="TRY" />
                  </label>
                  <OfferScheduleFields />
                </div>

                <label className="pdash-form-row">
                  <span>Mesaj *</span>
                  <textarea name="message" required placeholder="Müşteriye iletmek istediğiniz açıklama" />
                </label>
                <label className="pdash-form-row">
                  <span>Garanti notu</span>
                  <textarea name="warrantyNote" />
                </label>
                <label className="pdash-form-row">
                  <span>İç not</span>
                  <textarea name="internalNote" placeholder="Müşteri görmez, sadece sizin notunuz" />
                </label>

                {costPreview?.kind === 'CREDITS' ? (
                  <p
                    className="pdash-card-sub"
                    style={{ paddingTop: 12, borderTop: '1px solid var(--color-divider)' }}
                  >
                    Teklif sonrası bakiye: <strong>{creditBalance - costPreview.creditCost}</strong> kredi
                  </p>
                ) : null}

                {costPreview?.kind === 'INSUFFICIENT_CREDITS' ? (
                  <div className="pdash-notice pdash-notice-warn">
                    Teklif göndermek için {offerCreditCost} kredi gerekir; bakiyeniz {creditBalance}.
                  </div>
                ) : null}

                <button
                  className="pdash-btn pdash-btn-primary pdash-btn-block"
                  type="submit"
                  disabled={offerBlocked}
                >
                  Teklifi Gönder
                  {spendsCredits && offerCreditCost !== null ? ` · ${offerCreditCost} kredi` : ''}
                </button>

                <p className="pdash-card-sub">{refundPolicy.unviewedOfferRefundNotice}</p>
              </form>
            )}
          </section>
        </aside>
      </div>
    </ProviderShell>
  );
}

/** The API's preview of this offer's cost, or null when it cannot be read. */
async function readOfferCost(providerId: string, requestId: string): Promise<OfferCostPreview | null> {
  try {
    return await apiFetch<OfferCostPreview>(`/providers/${providerId}/requests/${requestId}/offer-cost`);
  } catch {
    return null;
  }
}

function renderBreakdownRows(breakdown: Record<string, RequestQualityBreakdownComponent> | null) {
  if (!breakdown) {
    return (
      <tr>
        <td colSpan={5} className="muted">
          Kırılım kaydı yok.
        </td>
      </tr>
    );
  }

  // A row that does not apply to this request left the denominator: it shows
  // no points and no maximum rather than a 0 that reads like a miss.
  return orderedQualityBreakdown(breakdown).map(([key, component]) => {
    const applicable = component.applicable !== false;
    return (
      <tr key={key}>
        <td>{qualityBreakdownLabel(key)}</td>
        <td>{applicable ? component.points : '—'}</td>
        <td>{applicable ? component.max : '—'}</td>
        <td>
          <span className={component.passed ? 'tag tag-ink' : 'tag tag-neutral'}>
            {qualityBreakdownStatus(component)}
          </span>
        </td>
        <td className="muted">{qualityBreakdownDetail(component) ?? '—'}</td>
      </tr>
    );
  });
}

function formatValue(value: unknown) {
  if (Array.isArray(value)) {
    return value.join(', ');
  }

  if (typeof value === 'boolean') {
    return value ? 'Evet' : 'Hayır';
  }

  if (value === null || value === undefined) {
    return '-';
  }

  return String(value);
}

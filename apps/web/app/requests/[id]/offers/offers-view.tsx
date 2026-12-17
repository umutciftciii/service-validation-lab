'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
// Types only: `lib/api` reaches for next/headers and cannot be bundled here.
import type { OfferStatus, RequestOfferPreview } from '../../../../lib/api';
import {
  formatDate,
  formatDateTime,
  // The minor-unit formatter: offer amounts are stored in kuruş.
  formatPrice,
  statusLabel,
} from '../../../../lib/formatters';
import { IconArrowRight, IconClipList, IconCompare } from '../../../landing-icons';
import { RatingSummaryLine } from '../../../review-stars';
import { isImpressionTrackable } from './offer-impressions';
import { OFFER_IMPRESSION_ATTRIBUTE, useOfferImpressions } from './use-offer-impressions';

type OffersViewProps = {
  requestId: string;
  /**
   * What the empty box says under "Henüz teklif gelmedi". The page chooses it
   * from the request's real state (see `noOffersYetText`); left out, the
   * reached-providers sentence the box always had.
   */
  emptyText?: string;
  /** Already filtered and sorted by the server: no withdrawn offers, price ascending. */
  offers: RequestOfferPreview[];
  /**
   * Whether provider reviews are on, as the server read the switch. Off, no
   * card mentions a rating at all — not even the "not enough yet" sentence,
   * which would announce a feature that does not exist for this customer.
   */
  reviewsEnabled?: boolean;
};

/**
 * The live offers, in two readings of the same data: a list and a side-by-side
 * table. Nothing is fetched here — the server handed over the exact set the
 * customer may act on, and switching view never changes it.
 */
export function OffersView({ requestId, offers, reviewsEnabled = false, emptyText }: OffersViewProps) {
  const [mode, setMode] = useState<'list' | 'compare'>('list');
  // OFFER-VIEW-001: which cards this screen has really shown the customer. A
  // card counts only once its price and content stayed on screen for a second
  // in the foreground tab — opening the page does not show what is below it.
  const viewport = useRef<HTMLDivElement>(null);
  const trackableIds = offers.filter(isImpressionTrackable).map((offer) => offer.id);
  useOfferImpressions(requestId, mode === 'list' ? 'LIST' : 'COMPARE', trackableIds, viewport);

  if (offers.length === 0) {
    return (
      <div className="cdash-empty" data-testid="offers-empty">
        <h3>Henüz teklif gelmedi</h3>
        <p>{emptyText ?? 'Teklifler geldikçe burada görüntülenecektir.'}</p>
        <Link className="cdash-btn cdash-btn-secondary" href="/requests/my">
          Taleplere dön
        </Link>
      </div>
    );
  }

  // The cheapest offer, which is simply the first one after the server's sort.
  // With a single offer there is nothing to be cheapest *than*, so nothing is
  // marked — and a closed offer is never marked: it is not an amount the
  // customer can take.
  const openOffers = offers.filter((offer) => !offerIsClosed(offer));
  const lowestId = openOffers.length > 1 ? (openOffers[0]?.id ?? null) : null;

  return (
    <>
      <div className="cdash-section-head">
        <h2 className="cdash-section-title">
          <span>Gelen teklifler</span>
          <span className="cdash-section-count">{offers.length}</span>
        </h2>
        <div className="tabstrip" role="tablist" aria-label="Teklif görünümü">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'list'}
            className={`cdash-tab${mode === 'list' ? ' is-active' : ''}`}
            onClick={() => setMode('list')}
          >
            <IconClipList size={14} />
            Liste
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'compare'}
            className={`cdash-tab${mode === 'compare' ? ' is-active' : ''}`}
            onClick={() => setMode('compare')}
          >
            <IconCompare size={14} />
            Karşılaştırma tablosu
          </button>
        </div>
      </div>

      {mode === 'list' ? (
        <div ref={viewport}>
          {offers.map((offer) => (
            <OfferRow
              key={offer.id}
              offer={offer}
              requestId={requestId}
              isLowest={offer.id === lowestId}
              reviewsEnabled={reviewsEnabled}
            />
          ))}
        </div>
      ) : (
        <div ref={viewport}>
          <CompareTable offers={offers} requestId={requestId} lowestId={lowestId} />
        </div>
      )}
    </>
  );
}

function OfferRow({
  offer,
  requestId,
  isLowest,
  reviewsEnabled,
}: {
  offer: RequestOfferPreview;
  requestId: string;
  isLowest: boolean;
  reviewsEnabled: boolean;
}) {
  const initials = getInitials(offer.provider.businessName);
  const offerReference = offer.offerNumber ?? `#${offer.id.slice(-6).toUpperCase()}`;
  const closed = offerIsClosed(offer);

  return (
    <article
      className="cdash-offer"
      data-offer-status={offer.status}
      {...{ [OFFER_IMPRESSION_ATTRIBUTE]: offer.id }}
    >
      <div className="cdash-offer-head">
        <div className="cdash-offer-provider">
          <span className="cdash-offer-avatar" aria-hidden="true">
            {initials}
          </span>
          <div style={{ minWidth: 0 }}>
            {/*
              The name opens the business's public page. The page itself applies
              the visibility rule (an unlistable business is a 404 there), so
              the link carries nothing but the id the offer already has.
            */}
            <h3 className="cdash-offer-name">
              <Link href={`/isletme/${offer.provider.id}`} data-testid="offer-provider-link">
                {offer.provider.businessName}
              </Link>
            </h3>
            <p className="cdash-offer-sub">
              {offer.provider.city}
              {offer.provider.district ? `, ${offer.provider.district}` : ''} ·{' '}
              {formatDateTime(offer.submittedAt)} · {offerReference}
            </p>
            {/*
              The provider's public rating, read from the provider and not the
              offer: null below the public threshold and null for everybody
              while the feature is off, so the same business reads the same on
              every card and on the vitrin. The threshold sentence is shown
              here on purpose — a customer comparing offers should see that a
              rating is absent rather than wonder whether the card forgot it.
            */}
            {reviewsEnabled && offer.provider.reviewSummary !== undefined ? (
              <RatingSummaryLine summary={offer.provider.reviewSummary} testId="offer-review-summary" />
            ) : null}
          </div>
          <span className={offerStatusClass(offer.status)}>{offerStatusLabel(offer.status)}</span>
        </div>

        {offer.message ? <p className="cdash-offer-message">{offer.message}</p> : null}

        <div className="cdash-offer-tags">
          {isLowest ? <span className="tag tag-accent">En düşük tutar</span> : null}
          {offer.warrantyNote ? <span className="tag tag-neutral">Garanti notu var</span> : null}
          {offer.estimatedCompletionDate ? (
            <span className="tag tag-neutral">
              Tahmini bitiş: {formatDate(offer.estimatedCompletionDate)}
            </span>
          ) : null}
        </div>

        {offer.warrantyNote ? (
          <p className="cdash-offer-warranty">Garanti notu: {offer.warrantyNote}</p>
        ) : null}
      </div>

      <div className="cdash-offer-side">
        <span className="cdash-offer-price-label">Teklif tutarı</span>
        <span className="cdash-offer-price">{formatPrice(offer.priceAmount, offer.currency)}</span>
        {/*
          A closed offer is read, not acted on: the request it answered was
          taken down, so there is nothing left to review or accept.
        */}
        {closed ? (
          <p className="cdash-offer-sub" data-testid="offer-closed-note">
            {closedOfferText(offer)}
          </p>
        ) : (
          <div className="cdash-offer-actions">
            <Link
              className="cdash-btn cdash-btn-primary cdash-btn-block"
              href={`/requests/${requestId}/offers/${offer.id}`}
            >
              Teklifi İncele
              <IconArrowRight size={12} />
            </Link>
          </div>
        )}
      </div>
    </article>
  );
}

const COMPARE_ROWS: ReadonlyArray<{
  label: string;
  render: (offer: RequestOfferPreview) => string;
  /**
   * OFFER-VIEW-001: the cell whose being on screen counts as the comparison
   * having shown this offer. The amount is the offer's core, and the column
   * scrolls sideways, so a column off to the right is not counted.
   */
  impression?: true;
}> = [
  {
    label: 'Teklif tutarı',
    render: (offer) => formatPrice(offer.priceAmount, offer.currency),
    impression: true,
  },
  {
    label: 'Garanti',
    render: (offer) => offer.warrantyNote ?? 'Belirtilmedi',
  },
  {
    label: 'En erken başlangıç',
    render: (offer) => (offer.estimatedStartDate ? formatDate(offer.estimatedStartDate) : 'Belirtilmedi'),
  },
  {
    label: 'Tahmini bitiş',
    render: (offer) =>
      offer.estimatedCompletionDate ? formatDate(offer.estimatedCompletionDate) : 'Belirtilmedi',
  },
  {
    label: 'Teklif tarihi',
    render: (offer) => formatDateTime(offer.submittedAt),
  },
  {
    label: 'Durum',
    render: (offer) => offerStatusLabel(offer.status),
  },
];

/**
 * The same offers, side by side.
 *
 * Only the fields the offer actually carries appear as rows: no experience or
 * "materials included" column, because no offer records those. The rating is
 * the provider's public summary, read from the provider rather than the
 * offer, and it stays on the list card rather than becoming a row here —
 * the table compares what was offered, not who offered it. The highlighted
 * column is the cheapest one — a fact, not a recommendation.
 */
function CompareTable({
  offers,
  requestId,
  lowestId,
}: {
  offers: RequestOfferPreview[];
  requestId: string;
  lowestId: string | null;
}) {
  return (
    <>
      <div className="compare-panel">
        <div className="tablewrap" role="region" aria-label="Teklif karşılaştırma tablosu" tabIndex={0}>
          <table className="compare-table">
            <caption className="visually-hidden">Gelen tekliflerin karşılaştırması</caption>
            <thead>
              <tr>
                <th scope="col" className="compare-row-label">
                  Kriter
                </th>
                {offers.map((offer) => (
                  <th
                    scope="col"
                    key={offer.id}
                    className={offer.id === lowestId ? 'compare-col-recommended' : undefined}
                  >
                    <span className="compare-head-name">{offer.provider.businessName}</span>
                    <span className="compare-head-meta">
                      {offer.provider.city}
                      {offer.provider.district ? `, ${offer.provider.district}` : ''}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {COMPARE_ROWS.map((row) => (
                <tr key={row.label}>
                  <th scope="row" className="compare-row-label">
                    {row.label}
                  </th>
                  {offers.map((offer) => (
                    <td
                      key={offer.id}
                      className={offer.id === lowestId ? 'compare-col-recommended' : undefined}
                      {...(row.impression ? { [OFFER_IMPRESSION_ATTRIBUTE]: offer.id } : {})}
                    >
                      {row.render(offer)}
                    </td>
                  ))}
                </tr>
              ))}
              <tr>
                <th scope="row" className="compare-row-label">
                  Karar
                </th>
                {offers.map((offer) => (
                  <td
                    key={offer.id}
                    className={offer.id === lowestId ? 'compare-col-recommended' : undefined}
                  >
                    {/*
                      Kabul etme adımı teklif detayında kalır: geri alınamaz bir
                      karar, sonuçlarının yazılı olduğu ekranda onaylanır.
                    */}
                    {offerIsClosed(offer) ? (
                      <span className="cdash-offer-sub">{closedOfferText(offer)}</span>
                    ) : (
                      <Link
                        className={
                          offer.id === lowestId
                            ? 'cdash-btn cdash-btn-primary cdash-btn-sm'
                            : 'cdash-btn cdash-btn-secondary cdash-btn-sm'
                        }
                        href={`/requests/${requestId}/offers/${offer.id}`}
                      >
                        Teklifi İncele
                      </Link>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="compare-notes">
        <div className="compare-note-cell">
          <span className="compare-note-title">Kabul edince ne olur?</span>
          Talep eşleşir, diğer teklifler kapanır ve yeni teklif alınmaz.
        </div>
        <div className="compare-note-cell">
          <span className="compare-note-title">Fiyat tek kriter değil</span>
          Garanti, başlangıç zamanı ve teklif mesajını birlikte değerlendirin.
        </div>
        <div className="compare-note-cell">
          <span className="compare-note-title">Ödeme TakTick üzerinden değil</span>
          Ücret, anlaştığınız hizmet verenle doğrudan görüşülür.
        </div>
      </div>
    </>
  );
}

const OFFER_STATUS_LABELS: Record<OfferStatus, string> = {
  SUBMITTED: 'Bekliyor',
  VIEWED: 'Görüntülendi',
  SHORTLISTED: 'Kısa listede',
  ACCEPTED: 'Kabul edildi',
  REJECTED: 'Reddedildi',
  WITHDRAWN: 'Geri çekildi',
  EXPIRED: 'Süresi doldu',
  CANCELLED: 'Kapatıldı',
};

/**
 * Why a CANCELLED offer is on the list at all: the platform took the request
 * down and closed every offer on it. Read-only — no detail link, no accept.
 */
// Neutral on purpose: a request removed by the platform and one cancelled
// (PR #118) both close their offers, and this list does not know which.
const CLOSED_OFFER_TEXT = 'Talep kapandığı için kapatıldı';

function offerIsClosed(offer: RequestOfferPreview): boolean {
  return offer.status === 'CANCELLED' || offer.status === 'EXPIRED';
}

function closedOfferText(offer: RequestOfferPreview): string {
  return offer.status === 'EXPIRED' ? 'Talebin süresi dolduğu için kapandı' : CLOSED_OFFER_TEXT;
}

function offerStatusLabel(status: OfferStatus): string {
  return OFFER_STATUS_LABELS[status] ?? statusLabel(status);
}

function offerStatusClass(status: OfferStatus): string {
  switch (status) {
    case 'ACCEPTED':
      return 'tag tag-ink';
    case 'REJECTED':
    case 'WITHDRAWN':
    case 'EXPIRED':
    case 'CANCELLED':
      return 'tag tag-neutral';
    case 'SHORTLISTED':
      return 'tag tag-accent';
    case 'SUBMITTED':
    case 'VIEWED':
    default:
      return 'tag tag-neutral';
  }
}

function getInitials(value: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  if (!cleaned) return 'H';
  const parts = cleaned.split(/\s+/).slice(0, 2);
  return parts.map((p) => p.charAt(0).toLocaleUpperCase('tr-TR')).join('') || 'H';
}

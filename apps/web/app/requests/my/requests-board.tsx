'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import type { CustomerServiceRequest } from '../../../lib/api';
import { CategoryVisual } from '../../category-visual';
import { IconArrowRight, IconSearch } from '../../landing-icons';
import { formatDateTime, statusLabel } from '../../../lib/request-formatters';
import { qualityLabel } from '../../../lib/formatters';
import { ReviewStars } from '../../review-stars';
import { statusPillClass } from '../../status-pill';
import { PHONE_VERIFICATION_ANCHOR } from '../../../lib/request-lifecycle';

type RequestsBoardProps = {
  requests: CustomerServiceRequest[];
  /** Whether provider reviews are on, as the server read the switch. */
  reviewsEnabled?: boolean;
};

/**
 * The one tab each status belongs to, so the tabs' counts add up to "Tümü"
 * (M-07). Every value of the API's enum is here; requests-board.spec.tsx
 * compares the two. A status this build has not heard of falls into
 * "İncelemede" rather than out of every tab.
 */
export const REQUEST_STATUS_TAB: Readonly<Record<string, 'live' | 'review' | 'matched' | 'done' | 'closed'>> = {
  DRAFT: 'review',
  SUBMITTED: 'review',
  IN_REVIEW: 'review',
  // The last automatic round failed and staff are looking at it.
  MATCH_REVIEW: 'review',
  APPROVED: 'live',
  MATCHED: 'matched',
  COMPLETED: 'done',
  EXPIRED: 'closed',
  CANCELLED: 'closed',
  REJECTED: 'closed',
};

/** The status groups the board filters by, matched against the API's own enum. */
const TABS: ReadonlyArray<{ key: string; label: string; match: (status: string) => boolean }> = [
  { key: 'all', label: 'Tümü', match: () => true },
  { key: 'live', label: 'Yayında', match: (s) => REQUEST_STATUS_TAB[s] === 'live' },
  { key: 'review', label: 'İncelemede', match: (s) => (REQUEST_STATUS_TAB[s] ?? 'review') === 'review' },
  { key: 'matched', label: 'Eşleşen', match: (s) => REQUEST_STATUS_TAB[s] === 'matched' },
  { key: 'done', label: 'Tamamlanan', match: (s) => REQUEST_STATUS_TAB[s] === 'done' },
  { key: 'closed', label: 'Kapanan', match: (s) => REQUEST_STATUS_TAB[s] === 'closed' },
];

export function RequestsBoard({ requests, reviewsEnabled = false }: RequestsBoardProps) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState('all');

  const normalizedQuery = query.trim().toLocaleLowerCase('tr-TR');
  const activeTab = TABS.find((entry) => entry.key === tab) ?? TABS[0]!;

  const filtered = useMemo(() => {
    return requests.filter((request) => {
      if (!activeTab.match(request.status)) return false;
      if (!normalizedQuery) return true;

      const haystack = [
        request.category?.name ?? '',
        request.city ?? '',
        request.district ?? '',
        request.requestNumber ?? '',
        statusLabel(request.status),
      ]
        .join(' ')
        .toLocaleLowerCase('tr-TR');
      return haystack.includes(normalizedQuery);
    });
  }, [requests, normalizedQuery, activeTab]);

  const totalCount = requests.length;

  return (
    <div>
      <div className="tabstrip-wrap">
        <div className="tabstrip" role="tablist" aria-label="Talep durumu">
          {TABS.map((entry) => {
            const isActive = entry.key === tab;
            return (
              <button
                key={entry.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`cdash-tab${isActive ? ' is-active' : ''}`}
                onClick={() => setTab(entry.key)}
              >
                {entry.label}
                <span className="cdash-tab-count" data-testid={`requests-tab-count-${entry.key}`}>
                  {requests.filter((request) => entry.match(request.status)).length}
                </span>
              </button>
            );
          })}
        </div>

        <div className="cdash-search">
          <IconSearch size={14} />
          <input
            type="search"
            placeholder="Talep ara..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Talep ara"
          />
        </div>
      </div>

      <p className="tabstrip-count" style={{ margin: '12px 0 0' }} aria-live="polite">
        {filtered.length} talep gösteriliyor
      </p>

      {totalCount === 0 ? (
        <div className="cdash-empty" style={{ marginTop: 24 }}>
          <h3>Henüz talep oluşturmadınız</h3>
          <p>Bir kategori seçerek ilk talebinizi oluşturabilirsiniz.</p>
          <Link className="cdash-btn cdash-btn-primary" href="/categories">
            Hizmet kategorilerine git
          </Link>
        </div>
      ) : filtered.length === 0 ? (
        <div className="cdash-empty" style={{ marginTop: 24 }}>
          <h3>Sonuç bulunamadı</h3>
          <p>
            Seçtiğiniz filtreyle eşleşen talep yok. Filtreyi veya aramayı temizleyerek tüm
            taleplerinizi görüntüleyebilirsiniz.
          </p>
          <button
            type="button"
            className="cdash-btn cdash-btn-secondary"
            onClick={() => {
              setQuery('');
              setTab('all');
            }}
          >
            Filtreyi temizle
          </button>
        </div>
      ) : (
        <div className="rowlist" style={{ marginTop: 16 }}>
          {filtered.map((request) => (
            <RequestRow key={request.id} request={request} reviewsEnabled={reviewsEnabled} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A neutral, factual line for a closed request: what happened and what it means
 * from here. No apology, no blame, and no promise that anything will change.
 */
function statusNote(request: CustomerServiceRequest): string | null {
  if (request.status !== 'EXPIRED') {
    return null;
  }

  return request.expiredAt
    ? `Talebin geçerlilik süresi ${formatDateTime(request.expiredAt)} tarihinde doldu. Yeni teklif alınmıyor.`
    : 'Talebin geçerlilik süresi doldu. Yeni teklif alınmıyor.';
}

/**
 * What the row says about the customer's review of this job: the star they
 * gave, that it was taken down, or the invitation to write one. The window
 * is not checked here — the review page answers for that, and a customer
 * whose 90 days ran out is told so there rather than by a missing button.
 */
function ReviewRowAction({ request }: { request: CustomerServiceRequest }) {
  const review = request.review ?? null;
  const href = `/requests/${request.id}/degerlendir`;

  if (review && review.removedAt) {
    return (
      <Link className="cdash-btn cdash-btn-secondary" href={href} data-testid="review-removed-note">
        Değerlendirme kaldırıldı
      </Link>
    );
  }

  if (review) {
    return (
      <Link className="cdash-btn cdash-btn-secondary" href={href} data-testid="review-given">
        <ReviewStars value={review.rating} testId="review-row-stars" />
        <span>Değerlendirmeniz</span>
      </Link>
    );
  }

  return (
    <Link className="cdash-btn cdash-btn-primary" href={href} data-testid="review-cta">
      Değerlendir
    </Link>
  );
}

function RequestRow({ request, reviewsEnabled }: { request: CustomerServiceRequest; reviewsEnabled: boolean }) {
  const hasOffers = request.offersCount > 0;
  // The API's own word that the request waits for this customer's proof of
  // their number — never read off the status, which also says SUBMITTED for a
  // request waiting on an operator.
  const awaitingPhone = request.awaitingPhoneVerification === true;
  const note = statusNote(request);
  const ctaLabel = hasOffers ? 'Teklifleri gör' : 'Detaylar';
  const ctaClass =
    hasOffers && !awaitingPhone ? 'cdash-btn cdash-btn-primary' : 'cdash-btn cdash-btn-secondary';
  const referenceLabel = request.requestNumber ?? `#${request.id.slice(-6).toUpperCase()}`;

  return (
    <article className="datarow" data-testid="request-card" data-request-id={request.id}>
      <span className="datarow-media">
        <CategoryVisual
          illustrationKey={request.category?.illustrationKey}
          name={request.category?.name ?? 'Talep'}
          iconSize={26}
          alt=""
        />
      </span>

      <div className="datarow-body">
        <h2 className="datarow-title">
          <span>{request.category?.name ?? 'Talep'}</span>
          <span className={statusPillClass(request.status)} data-testid="request-status">
            {statusLabel(request.status)}
          </span>
          {awaitingPhone ? (
            <span className="tag tag-accent tag-multiline" data-testid="request-phone-pending">
              Telefon doğrulaması bekliyor
            </span>
          ) : null}
        </h2>
        <p className="datarow-meta">
          <span>{referenceLabel}</span>
          <span>
            {request.city}
            {request.district ? `, ${request.district}` : ''}
          </span>
          <span>{formatDateTime(request.submittedAt)}</span>
        </p>
        {note ? <p className="cdash-card-note">{note}</p> : null}
      </div>

      <div className="datarow-stat">
        <span className="datarow-stat-label">Kalite</span>
        <span className="datarow-stat-value" data-testid="request-quality-label">
          {qualityLabel(request.qualityLabel)}
        </span>
      </div>

      <div className="datarow-stat">
        <span className="datarow-stat-label">Teklif</span>
        <span className="datarow-stat-value" data-testid="request-offers-count">
          {request.offersCount}
        </span>
      </div>

      <div className="datarow-actions">
        {awaitingPhone ? (
          // The one thing this request needs from the customer, first: the
          // existing card on the request's own page, by its anchor.
          <Link
            className="cdash-btn cdash-btn-primary"
            href={`/requests/${request.id}/offers#${PHONE_VERIFICATION_ANCHOR}`}
            data-testid="request-phone-pending-cta"
          >
            Telefonu doğrula
            <IconArrowRight size={12} />
          </Link>
        ) : null}
        <Link className={ctaClass} href={`/requests/${request.id}/offers`}>
          {ctaLabel}
          <IconArrowRight size={12} />
        </Link>
        {/*
          The review, on the row of a completed job. `reviewsEnabled` is the
          switch as the server read it; while it is off the completed row is
          exactly what it was before the feature — no button, no star.
        */}
        {reviewsEnabled && request.status === 'COMPLETED' ? (
          <ReviewRowAction request={request} />
        ) : null}
      </div>
    </article>
  );
}

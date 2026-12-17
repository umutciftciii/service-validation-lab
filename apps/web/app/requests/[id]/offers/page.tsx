import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  apiFetch,
  type CustomerReviewState,
  CustomerServiceRequestDetail,
  MatchedProviderContact,
  fetchOrNotFound,
  loadMatchedContact,
  MATCHED_CONTACT_UNAVAILABLE_MESSAGES,
  RequestOfferPreview,
  formatDateTime,
  getCurrentUser,
  getMarketplacePublishPolicy,
  qualityBadgeClass,
  qualityLabel,
  qualityTipText,
  statusLabel,
} from '../../../../lib/api';
import {
  cancelledOutcomeText,
  maskPhoneForDisplay,
  noOffersYetText,
  requestSummaryBody,
  requestTimelineSteps,
} from '../../../../lib/request-lifecycle';
import { REQUEST_CONTENT_TITLE, requestContentRows } from '../../../../lib/request-content';
import { CustomerShell } from '../../customer-shell';
import { IconArrowLeft, IconCheck, IconMail, IconPhone } from '../../../landing-icons';
import { ReviewStars } from '../../../review-stars';
import { statusPillClass } from '../../../status-pill';
import { CancelRequestDialog } from './cancel-request-dialog';
import { CompleteRequestDialog } from './complete-request-dialog';
import { PhoneVerificationCard } from './phone-verification-card';
import { readTurnstileWebConfig } from '../../../../lib/turnstile';
import { OffersView } from './offers-view';
import { matchSupportHref } from '../../../../lib/support-subject';
import { ServiceIssueDialog } from './service-issue-dialog';
import {
  SERVICE_ISSUE_OUTCOME_MESSAGES,
  SERVICE_ISSUE_REASON_LABELS,
} from '../../../../lib/service-issue';
import type { CustomerMatchRoundHistory } from '../../../../lib/api';
import { privatePageMetadata } from '../../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Gelen teklifler');

type RequestOffersPageProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Open, unmatched statuses: the only ones a customer may cancel from. A request
 * the team is reviewing after three failed matches (MATCH_REVIEW) has no live
 * match either, so its owner may still call it off.
 */
const CUSTOMER_CANCELLABLE_STATUSES: ReadonlySet<string> = new Set([
  'SUBMITTED',
  'IN_REVIEW',
  'APPROVED',
  'MATCH_REVIEW',
]);
const CUSTOMER_LIVE_OFFER_STATUSES: ReadonlySet<string> = new Set(['SUBMITTED', 'VIEWED', 'SHORTLISTED']);

/**
 * Every outcome but `cancelled`, whose sentence depends on whether anybody had
 * made an offer (G-10 / PR-A: `cancelledOutcomeText`).
 */
const CANCEL_OUTCOME_MESSAGES: Record<string, { tone: 'success' | 'error'; text: string }> = {
  matched: {
    tone: 'error',
    text: 'Talebiniz iptal edilmedi: bir teklifi kabul ettiğiniz için talep artık sizin tarafınızdan iptal edilemez. Destek ekibimizle iletişime geçebilirsiniz.',
  },
  closed: { tone: 'error', text: 'Talebiniz iptal edilmedi: talep zaten kapanmış.' },
  changed: {
    tone: 'error',
    text: 'Talebiniz iptal edilmedi: bu sayfa açıkken talebin ya da bir teklifin durumu değişti. Güncel durumu aşağıda görebilir, gerekirse yeniden deneyebilirsiniz.',
  },
  unavailable: {
    tone: 'error',
    text: 'Talebiniz şu anda iptal edilemedi; talep ve teklifler değişmedi. Lütfen daha sonra tekrar deneyin ya da destek ekibimizle iletişime geçin.',
  },
};

/** M-06: what a second click, or a click on a match that has since ended, is told. */
const COMPLETE_OUTCOME_MESSAGES: Record<string, string> = {
  already: 'Bu hizmet daha önce tamamlandı olarak işaretlenmiş; yeniden işlem yapılmadı.',
  closed:
    'Hizmet tamamlandı olarak işaretlenmedi: talebin durumu bu arada değişmiş. Güncel durumu aşağıda görebilirsiniz.',
};

export default async function RequestOffersPage({ params, searchParams }: RequestOffersPageProps) {
  const { id } = await params;
  const query = (await searchParams) ?? {};
  const verificationState = typeof query.verification === 'string' ? query.verification : null;
  const cancelOutcome = typeof query.cancel === 'string' ? query.cancel : null;
  const completeOutcome = typeof query.complete === 'string' ? COMPLETE_OUTCOME_MESSAGES[query.complete] : undefined;
  const issueOutcome = typeof query.issue === 'string' ? query.issue : null;

  const user = await getCurrentUser();
  if (!user || user.role !== 'CUSTOMER') {
    redirect(`/login?redirectTo=/requests/${id}/offers`);
  }

  // An unknown request and somebody else's request are the same 404 here: the
  // API answers 403 for a request that belongs to another customer, and telling
  // this one that it exists would be a disclosure on its own.
  const [offers, summary, matchedContact] = await Promise.all([
    fetchOrNotFound(() => apiFetch<RequestOfferPreview[]>(`/service-requests/${id}/offers`)),
    // The owner's own read of the request — the list row plus what they wrote
    // into the form. The API answers it for the owner alone (404 for anybody
    // else), and this page has already been told by the offers call that the
    // request is theirs; a failed read renders the page without the summary
    // rather than as an error.
    safeFetchMyRequest(id),
    // Its own request, never part of the offer payload. The result says which
    // kind of "no" came back, because a customer looking at their own matched
    // request is entitled to know why the details are missing.
    loadMatchedContact<MatchedProviderContact>(`/service-requests/${id}/matched-contact`),
  ]);

  // Only a request waiting for the customer's own proof needs to say what
  // that proof leads to — publish or review — and that is the switch's word,
  // read fail-closed exactly as the request form reads it. Display only: the
  // API decides what verifying does in its own flow.
  const awaitingVerification = summary?.awaitingPhoneVerification === true;
  const autoPublishEnabled = awaitingVerification ? await getMarketplacePublishPolicy() : false;
  // The customer's review state for this request. Read for every status, not
  // only COMPLETED, because it also answers whether reviews are on at all:
  // `disabled` is what the API says while the switch is off, and that is the
  // one signal this page has for hiding every rating on the offer cards. A
  // failure hides them too — the safe side of a missing line.
  const reviewState = await safeFetchReviewState(id);
  const reviewsEnabled = reviewState !== null && reviewState.eligibility !== 'disabled';
  // A withdrawn offer is not a choice the customer has, so it is kept out of the
  // comparison list and its count entirely. It stays visible further down, as a
  // neutral history line, because the customer did once receive it.
  const withdrawnOffers = offers.filter((offer) => offer.status === 'WITHDRAWN');
  const sortedOffers = offers
    .filter((offer) => offer.status !== 'WITHDRAWN')
    .sort((a, b) => a.priceAmount - b.priceAmount);
  const requestReference = summary?.requestNumber ?? `#${id.slice(-6).toUpperCase()}`;
  // Whether this customer has a match at all decides whether an unavailable
  // contact card is worth explaining or simply is not their business.
  const isMatched = summary?.status === 'MATCHED' || summary?.status === 'COMPLETED';
  // What the customer sent, row by row; an empty field has no row. The
  // location is the one row every request has, so the block is never empty
  // while the summary is there.
  const contentRows = summary ? requestContentRows(summary) : [];

  const cancelNotice =
    cancelOutcome === 'cancelled'
      ? {
          tone: 'success' as const,
          text: cancelledOutcomeText(offers.some((offer) => offer.status !== 'WITHDRAWN')),
        }
      : cancelOutcome
        ? CANCEL_OUTCOME_MESSAGES[cancelOutcome]
        : undefined;

  return (
    <CustomerShell user={user} active="offers">
      {cancelNotice ? (
        <div
          className={`cdash-notice ${cancelNotice.tone === 'success' ? '' : 'cdash-notice-error'}`}
          role="status"
          data-testid="customer-cancel-outcome"
        >
          {cancelNotice.text}
        </div>
      ) : null}
      {completeOutcome ? (
        <div className="cdash-notice" role="status" data-testid="complete-outcome">
          {completeOutcome}
        </div>
      ) : null}
      {issueOutcome && SERVICE_ISSUE_OUTCOME_MESSAGES[issueOutcome] ? (
        <div className="cdash-notice" role="status" data-testid="service-issue-outcome">
          {SERVICE_ISSUE_OUTCOME_MESSAGES[issueOutcome]}
        </div>
      ) : null}
      <Link className="cdash-page-back" href="/requests/my">
        <IconArrowLeft size={14} />
        <span>Taleplerime dön</span>
      </Link>

      <section className="cdash-summary">
        <div className="cdash-summary-main">
          <div className="cdash-summary-head">
            <span className={statusPillClass(summary?.status ?? 'SUBMITTED')} data-testid="request-status">
              {statusLabel(summary?.status ?? 'SUBMITTED')}
            </span>
            <span className="cdash-offer-sub">{requestReference}</span>
          </div>

          <h1 className="cdash-summary-title">{summary?.category?.name ?? 'Talep detayı'}</h1>

          <div className="cdash-summary-meta">
            <span>
              {summary ? (
                <>
                  {summary.city}
                  {summary.district ? `, ${summary.district}` : ''}
                </>
              ) : (
                '—'
              )}
            </span>
            <span>{summary ? formatDateTime(summary.submittedAt) : '—'}</span>
          </div>

          <hr className="cdash-summary-divider" />

          <span className="cdash-summary-label">Talep özeti</span>
          <p className="cdash-summary-body" data-testid="request-summary-body">
            {requestSummaryBody(summary, autoPublishEnabled)}
          </p>

          {summary?.status === 'REJECTED' ? (
            <p style={{ marginTop: 16 }} data-testid="request-rejected-actions">
              <Link className="btn btn-primary" href="/categories">
                Yeni talep oluştur
              </Link>{' '}
              <Link className="btn btn-secondary" href="/destek">
                Destek
              </Link>
            </p>
          ) : null}

          {contentRows.length > 0 ? (
            <section
              className="cdash-request-content"
              aria-labelledby="request-content-heading"
              data-testid="request-content"
              style={{ marginTop: 24 }}
            >
              <h3 className="cdash-summary-label" id="request-content-heading" style={{ margin: 0 }}>
                {REQUEST_CONTENT_TITLE}
              </h3>
              <dl className="cdash-info-grid" style={{ marginTop: 8 }}>
                {contentRows.map((row) => (
                  <div className="cdash-info-row" key={row.key} data-testid={`request-content-${row.key}`}>
                    <dt>{row.label}</dt>
                    <dd style={row.multiline ? { whiteSpace: 'pre-wrap' } : undefined}>{row.value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : null}

          {summary && !summary.phoneVerifiedAt && summary.status !== 'REJECTED' ? (
            <PhoneVerificationCard
              requestId={id}
              maskedPhone={maskPhoneForDisplay(summary.customerPhone)}
              required={awaitingVerification}
              autoPublishEnabled={autoPublishEnabled}
              state={verificationState}
              turnstile={readTurnstileWebConfig()}
            />
          ) : null}

          {/*
            The customer may cancel their own request until an offer is
            accepted (PR #118). Once matched there is no cancel here at all;
            the API would refuse it with 409 anyway.
          */}
          {summary && CUSTOMER_CANCELLABLE_STATUSES.has(summary.status) ? (
            <div style={{ marginTop: 16 }} data-testid="customer-cancel-area">
              <CancelRequestDialog
                requestId={id}
                liveOfferCount={offers.filter((offer) => CUSTOMER_LIVE_OFFER_STATUSES.has(offer.status)).length}
                hasEmail={Boolean(summary.customerEmail)}
              />
            </div>
          ) : null}

          {summary?.status === 'MATCHED' ? (
            <div style={{ marginTop: 16 }}>
              <CompleteRequestDialog requestId={id} reviewsEnabled={reviewsEnabled} />
            </div>
          ) : null}

          {/*
            REL-002 Faz 3: the service-issue entry, entirely the API's call —
            the cancellation-only link before the promised start day and the
            full form after it. Whenever there is no form — the switch is off,
            or the offer carries no promised days — the support path stands in
            for it, so a match in trouble always has somewhere to go (N-02).
          */}
          {summary?.status === 'MATCHED' && summary.serviceIssue?.canReport ? (
            <div style={{ marginTop: 12 }}>
              <ServiceIssueDialog requestId={id} view={summary.serviceIssue} />
            </div>
          ) : null}
          {summary?.status === 'MATCHED' && !summary.serviceIssue?.canReport ? (
            <p className="cdash-offer-sub" style={{ marginTop: 12 }} data-testid="service-issue-support">
              Bu eşleşmeyle ilgili bir sorun yaşıyorsanız{' '}
              <Link href={matchSupportHref(requestReference)}>destek ekibimizle iletişime geçin</Link>.
            </p>
          ) : null}

          {summary?.status === 'MATCH_REVIEW' ? (
            <div className="cdash-notice" role="status" style={{ marginTop: 16 }} data-testid="request-match-review">
              Talebiniz ekibimiz tarafından inceleniyor. Size dönüş yapacağız.
            </div>
          ) : null}

          {/*
            The review call to action, only once the job is done and only while
            reviews are on. The API's customer state is what says both: it is
            `disabled` with the switch off, and the link is simply absent then —
            the completed request looks exactly as it did before the feature.
          */}
          {summary?.status === 'COMPLETED' && reviewState && reviewState.eligibility !== 'disabled' ? (
            <div className="cdash-review-cta" data-testid="request-review-cta" style={{ marginTop: 16 }}>
              {reviewState.review ? (
                <>
                  <ReviewStars value={reviewState.review.rating} />
                  <Link className="cdash-btn cdash-btn-secondary" href={`/requests/${id}/degerlendir`}>
                    Değerlendirmenizi görün
                  </Link>
                </>
              ) : reviewState.eligibility === 'ok' ? (
                <Link className="cdash-btn cdash-btn-primary" href={`/requests/${id}/degerlendir`}>
                  Hizmet vereni değerlendir
                </Link>
              ) : (
                <span className="cdash-offer-sub">Değerlendirme süresi doldu.</span>
              )}
            </div>
          ) : null}
        </div>

        <aside className="cdash-summary-rail" aria-label="Talep durumu">
          {/*
            QUALITY-SCORE-001: the customer sees the label and what the request
            does not say — never the number. A sent request is not edited, so
            the tips read as what a business may ask about.
          */}
          <span className="cdash-summary-label">Talep kalitesi</span>
          <div className="quality-head">
            <span
              className={summary ? qualityBadgeClass(summary.qualityLabel) : 'badge'}
              data-testid="request-quality-label"
            >
              {summary ? qualityLabel(summary.qualityLabel) : '—'}
            </span>
          </div>
          {/* `?? []`: an API from before the tips reads as "nothing to add". */}
          {(summary?.qualityTips ?? []).length > 0 ? (
            <div style={{ marginTop: 12 }} data-testid="request-quality-tips">
              <p className="quality-note">Talepte eksik kalanlar; hizmet verenler bunları size sorabilir:</p>
              <ul className="quality-list">
                {(summary?.qualityTips ?? []).map((tip) => (
                  <li className="quality-item" key={tip}>
                    {qualityTipText(tip)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div style={{ marginTop: 24 }}>
            <span className="cdash-summary-label">Süreç</span>
            <ol className="pdash-timeline" style={{ marginTop: 12 }} data-testid="request-timeline">
              {requestTimelineSteps(summary, autoPublishEnabled).map((step) => (
                <TimelineStep key={step.title} title={step.title} done={step.done} meta={step.meta} />
              ))}
            </ol>
          </div>
        </aside>
      </section>

      {matchedContact.state === 'ready' ? (
        <MatchedContactSection contact={matchedContact.contact} />
      ) : isMatched && matchedContact.state === 'unavailable' ? (
        /*
          Matched, and the details did not load. This customer accepted an offer
          and was told the match was complete, so the section that should carry
          the provider's number must not just be absent. The sentence names the
          cause and nothing about the other party.
        */
        <section
          className="cdash-notice cdash-notice-error"
          role="status"
          data-testid="matched-contact-unavailable"
          style={{ marginTop: 24 }}
        >
          {MATCHED_CONTACT_UNAVAILABLE_MESSAGES[matchedContact.reason]}
        </section>
      ) : null}

      <OffersView
        requestId={id}
        offers={sortedOffers}
        reviewsEnabled={reviewsEnabled}
        emptyText={noOffersYetText(summary)}
      />

      {/*
        Ended matches: every earlier round that had one, and the current round
        too once it FAILED (MATCH_REVIEW keeps the failed Round 3 current).
      */}
      <PreviousMatches
        rounds={(summary?.rounds ?? []).filter(
          (round) => round.provider && (!round.isCurrent || round.status === 'FAILED'),
        )}
      />

      {withdrawnOffers.length > 0 ? (
        <>
          <div className="cdash-section-head">
            <h2 className="cdash-section-title">
              <span>Geçmiş</span>
              <span className="cdash-section-count">{withdrawnOffers.length}</span>
            </h2>
          </div>
          {/*
            Name, date and the fact of the withdrawal — nothing else. The price
            is deliberately absent: it is not an amount the customer can take,
            and showing it next to the live offers would read as a comparison.

            One sentence more for an offer the customer had already opened: they
            read it as a live choice, so its disappearance is told to them as a
            cancellation rather than filed away. It is about the offer only —
            the provider's credit and refund are not the customer's business
            and are not mentioned.
          */}
          <ul className="cdash-history" data-testid="withdrawn-offers">
            {withdrawnOffers.map((offer) => (
              <li
                className="cdash-history-item"
                key={offer.id}
                data-testid="withdrawn-offer"
                data-viewed={offer.viewedAt ? 'true' : 'false'}
              >
                <span className="tag tag-neutral">Teklif geri çekildi</span>
                <span className="cdash-history-name">{offer.provider.businessName}</span>
                <span className="cdash-history-time">{formatDateTime(offer.submittedAt)}</span>
                {offer.viewedAt ? (
                  <span
                    className="cdash-history-notice"
                    role="status"
                    data-testid="offer-withdrawn-notice"
                  >
                    Bu teklif hizmet veren tarafından iptal edilmiştir.
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </CustomerShell>
  );
}

/**
 * "Önceki eşleşmeler" (REL-002 Faz 3): the rounds before the current one that
 * had a match — the business, what became of it and when, and the round's
 * conversation, read-only. Nothing about the provider's side of a report.
 */
function PreviousMatches({ rounds }: { rounds: CustomerMatchRoundHistory[] }) {
  if (rounds.length === 0) {
    return null;
  }
  return (
    <section style={{ marginTop: 32 }} aria-labelledby="previous-matches-heading" data-testid="previous-matches">
      <div className="cdash-section-head">
        <h2 className="cdash-section-title" id="previous-matches-heading">
          <span>Önceki eşleşmeler</span>
          <span className="cdash-section-count">{rounds.length}</span>
        </h2>
      </div>
      <ul className="cdash-history">
        {rounds.map((round) => (
          <li className="cdash-history-item" key={round.roundNumber} data-testid="previous-match">
            <span className="tag tag-neutral">
              {round.status === 'FAILED'
                ? 'Aksaklık bildirildi'
                : round.status === 'COMPLETED'
                  ? 'Tamamlandı'
                  : round.status === 'CANCELLED'
                    ? 'İptal edildi'
                    : 'Kapandı'}
            </span>
            <span className="cdash-history-name">{round.provider?.businessName}</span>
            <span className="cdash-history-time">
              {formatDateTime(round.failedAt ?? round.completedAt ?? round.cancelledAt ?? round.matchedAt)}
            </span>
            {round.issue ? (
              <span className="cdash-history-notice" data-testid="previous-match-issue">
                {SERVICE_ISSUE_REASON_LABELS[round.issue.reason]} · Bildirim {round.issue.incidentNumber}
              </span>
            ) : null}
            {round.messageThreadId ? (
              <Link href={`/mesajlar/${round.messageThreadId}`} data-testid="previous-match-thread">
                Mesajları görüntüle (salt okunur)
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TimelineStep({
  title,
  done,
  meta,
}: {
  title: string;
  done: boolean;
  meta?: string | null;
}) {
  return (
    <li className={`pdash-timeline-item${done ? '' : ' is-idle'}`}>
      <div>
        <div className="pdash-timeline-title">{title}</div>
        {meta ? <div className="pdash-timeline-meta">{meta}</div> : null}
      </div>
    </li>
  );
}

/**
 * Shown only once the request is matched and the reveal is on record.
 *
 * Every value here came from the matched-contact route, which checks the match,
 * the audit row and the caller before it answers. Nothing on this page reads a
 * contact detail out of an offer, because no offer carries one.
 */
function MatchedContactSection({ contact }: { contact: MatchedProviderContact }) {
  const { provider } = contact;

  return (
    <>
      <section className="match-poster" style={{ marginTop: 32 }}>
        <span className="kicker">Eşleşme tamamlandı</span>
        <h2>Ustanla iletişime geçebilirsin.</h2>
        <p>
          Teklifini kabul ettiğin hizmet verenin iletişim bilgileri aşağıda. Paylaşım kayıt altına
          alındı.
        </p>
      </section>

      <section className="cdash-contact-card" data-testid="matched-contact" style={{ marginTop: 0 }}>
        <div className="cdash-contact-head">
          <h2 className="cdash-contact-title">İletişim bilgileri</h2>
          <span className="tag tag-ink">
            <IconCheck size={11} />
            Eşleşme tamamlandı
          </span>
        </div>

        <dl className="cdash-contact-list">
          <dt>İşletme</dt>
          <dd data-testid="matched-contact-name">{provider.businessName}</dd>
          <dt>Yetkili</dt>
          <dd>{provider.contactName}</dd>
          <dt>Telefon</dt>
          <dd>
            <a href={`tel:${provider.phone}`} data-testid="matched-contact-phone">
              {provider.phone}
            </a>
          </dd>
          <dt>E-posta</dt>
          <dd>{provider.email ? <a href={`mailto:${provider.email}`}>{provider.email}</a> : '-'}</dd>
          <dt>Konum</dt>
          <dd>
            {provider.city}
            {provider.district ? `, ${provider.district}` : ''}
          </dd>
          <dt>Paylaşım zamanı</dt>
          <dd>{formatDateTime(contact.revealedAt)}</dd>
        </dl>

        <div className="inline-actions">
          <a className="cdash-btn cdash-btn-primary" href={`tel:${provider.phone}`}>
            <IconPhone size={14} />
            Telefonla ara
          </a>
          {provider.email ? (
            <a className="cdash-btn cdash-btn-secondary" href={`mailto:${provider.email}`}>
              <IconMail size={14} />
              E-posta gönder
            </a>
          ) : null}
        </div>

        <p className="cdash-contact-note">
          Güvenli iletişim: bu bilgiler yalnızca eşleşen iki taraf arasında paylaşılır ve paylaşım
          kaydı tutulur.
        </p>
      </section>
    </>
  );
}

async function safeFetchReviewState(requestId: string): Promise<CustomerReviewState | null> {
  try {
    return await apiFetch<CustomerReviewState>(`/service-requests/${requestId}/review`);
  } catch {
    return null;
  }
}

async function safeFetchMyRequest(id: string): Promise<CustomerServiceRequestDetail | null> {
  try {
    return await apiFetch<CustomerServiceRequestDetail>(`/service-requests/my/${id}`);
  } catch {
    return null;
  }
}

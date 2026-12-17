import Link from 'next/link';
import { redirect } from 'next/navigation';
import {
  formatDateTime,
  formatPrice,
  getContactDisclosure,
  getCurrentUser,
} from '../../../lib/api';
import { IconArrowRight, IconPlus } from '../../landing-icons';
import { CustomerShell } from '../customer-shell';
import { loadCustomerMatches, loadCustomerRequests } from '../customer-panel-data';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Eşleşmelerim');

/**
 * The customer's matched jobs.
 *
 * "Eşleşmelerim" in the sidebar pointed at /requests/my — the same href as
 * "Taleplerim" — which is the defect the offers entry had: on the requests
 * screen the link led to the page already open, so nothing happened at all.
 * This is the screen it should have led to.
 *
 * Everything here is read from the two endpoints that already serve it, and
 * "matched" means exactly what the sidebar counter means: a request in MATCHED.
 * No new endpoint, no query parameter, no state rule of its own.
 */
export default async function CustomerMatchesPage() {
  const user = await getCurrentUser();
  if (!user || user.role !== 'CUSTOMER') {
    redirect('/login?redirectTo=/requests/matches');
  }

  const requests = await loadCustomerRequests();
  const matches = await loadCustomerMatches(requests);
  // The empty state below describes what accepting an offer will do, so it has
  // to describe what this deployment actually does. Contact sharing is off by
  // default; promising a contact card that will never appear is the same false
  // CTA as putting a "get in touch" button on a screen that has no details
  // behind it.
  const { enabled: contactSharingEnabled } = await getContactDisclosure();

  return (
    <CustomerShell user={user} active="matches">
      <header className="cdash-page-head">
        <div className="panel-head-row">
          <div>
            <span className="kicker">Genel bakış</span>
            <h1 className="cdash-page-title">Eşleşmelerim</h1>
            <p className="cdash-page-sub">
              Teklifini kabul ettiğiniz işler burada listelenir.
            </p>
          </div>
          <Link className="cdash-btn cdash-btn-primary" href="/categories">
            <IconPlus size={14} />
            Yeni Talep
          </Link>
        </div>
      </header>

      {matches.length === 0 ? (
        <div className="cdash-empty">
          <h3>Henüz eşleşme yok</h3>
          <p>
            {contactSharingEnabled
              ? 'Bir teklifi kabul ettiğinizde talebiniz eşleşir ve hizmet verenin iletişim bilgileri talep ekranınızda görünür.'
              : 'Bir teklifi kabul ettiğinizde talebiniz eşleşir ve kabul ettiğiniz teklif talep ekranınızda işaretlenir.'}
          </p>
          <Link className="cdash-btn cdash-btn-secondary" href="/requests/offers">
            Gelen teklifleri gör
          </Link>
        </div>
      ) : (
        <ul className="cdash-history" data-testid="customer-match-list">
          {matches.map(({ request, acceptedOffer }) => (
            <li className="cdash-history-item" key={request.id}>
              <span className="tag tag-ink">Eşleşti</span>
              <span className="cdash-history-name">
                {acceptedOffer?.provider.businessName ?? request.category.name}
              </span>
              <span className="cdash-history-time">
                {request.category.name} ·{' '}
                {request.requestNumber ?? `#${request.id.slice(-6).toUpperCase()}`} ·{' '}
                {request.city}, {request.district} · {formatDateTime(request.submittedAt)}
              </span>
              {acceptedOffer ? (
                <strong>{formatPrice(acceptedOffer.priceAmount, acceptedOffer.currency)}</strong>
              ) : null}
              {/*
                The request screen, which is where a matched request's contact
                details and its completion action already live.
              */}
              <Link className="cdash-btn cdash-btn-primary" href={`/requests/${request.id}/offers`}>
                Talebi aç
                <IconArrowRight size={14} />
              </Link>
              {acceptedOffer ? (
                <Link
                  className="cdash-btn cdash-btn-secondary"
                  href={`/requests/${request.id}/offers/${acceptedOffer.id}`}
                >
                  Kabul edilen teklif
                </Link>
              ) : null}
              {/*
                Straight to the conversation for this match. The link goes to
                the request rather than to a thread id because the thread is
                created the first time somebody opens it — and that page is also
                where a match that cannot carry a conversation says why, rather
                than this row having to work it out for every row it renders.
              */}
              <Link
                className="cdash-btn cdash-btn-secondary"
                href={`/mesajlar/talep/${request.id}`}
                data-testid="match-message-cta"
              >
                Mesaj gönder
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CustomerShell>
  );
}

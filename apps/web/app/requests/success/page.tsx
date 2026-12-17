import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  apiFetch,
  type CustomerServiceRequestDetail,
  fetchOrNotFound,
  getCurrentUser,
  getMarketplacePublishPolicy,
} from '../../../lib/api';
import {
  afterVerificationSentence,
  maskPhoneForDisplay,
  PHONE_VERIFICATION_ANCHOR,
  publishedReceiptText,
  VERIFY_PHONE_TITLE,
} from '../../../lib/request-lifecycle';
import { GuestActivationNote } from './activation-note';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Talebiniz alındı');

type RequestSuccessPageProps = {
  searchParams: Promise<{ id?: string }>;
};

/**
 * A Prisma cuid: 25 characters, `c` first, base-36 after. Anything else in the
 * `id` slot is a hand-edited or truncated link, and is a 404 before any call.
 */
const REQUEST_ID_PATTERN = /^c[a-z0-9]{24}$/;

/** `#4F2A1C` — the tail of the id, for a screen that has no session to ask for the real number. */
function referenceFromId(id: string) {
  return `#${id.slice(-6).toUpperCase()}`;
}

/**
 * The screen after a request is sent.
 *
 * ## Where the words come from
 *
 * From the request itself, never from the URL. The old version let the form
 * report `published=1` and trusted it; this one carries only the id and asks
 * the API what state the request is really in, so the page can never promise
 * providers that a request waiting for an operator does not have, nor a review
 * that a request born live will never get.
 *
 * ## Three readers
 *
 * - **The owning customer**, signed in: `GET /service-requests/my/:id`. The
 *   endpoint answers 404 for a request that is not theirs exactly as it does
 *   for one that does not exist, and this page turns both into the same
 *   not-found screen — an id alone discloses nothing about anybody's request.
 *   A vitrin lead is worded as addressed to one business; `APPROVED` as live;
 *   a request the API marks `awaitingPhoneVerification` as waiting for the
 *   customer's own proof of their number, with the way to the existing
 *   verification card; everything else as waiting for review.
 * - **A visitor** with no session — a guest who just sent the form. There is
 *   no authorised call to make, so nothing is claimed: a neutral receipt with
 *   a reference derived from the id, and the way to the account the platform
 *   opened for them. No status, no business, no offer count.
 * - **Anybody else** — a provider, an operator — has no request of their own
 *   to see here and gets the not-found screen.
 */
export default async function RequestSuccessPage({ searchParams }: RequestSuccessPageProps) {
  const { id } = await searchParams;
  if (!id || !REQUEST_ID_PATTERN.test(id)) {
    notFound();
  }

  // The request is already stored. A session lookup that fails must not turn
  // that into an error page, which would invite a second submission.
  let user: Awaited<ReturnType<typeof getCurrentUser>>;
  try {
    user = await getCurrentUser();
  } catch {
    return <PlainReceipt id={id} />;
  }

  if (!user) {
    return <GuestReceipt id={id} />;
  }

  if (user.role !== 'CUSTOMER') {
    notFound();
  }

  const request = await fetchOrNotFound(() =>
    apiFetch<CustomerServiceRequestDetail>(`/service-requests/my/${encodeURIComponent(id)}`),
  );

  // Only a request waiting for the customer's own proof needs to say what
  // that proof leads to; every other variant is worded from the status alone.
  const autoPublishEnabled = request.awaitingPhoneVerification
    ? await getMarketplacePublishPolicy()
    : false;

  return <CustomerReceipt request={request} autoPublishEnabled={autoPublishEnabled} />;
}

/** Says only what is certain without knowing who is asking. */
function PlainReceipt({ id }: { id: string }) {
  return (
    <main id="icerik">
      <div className="page-narrow">
        <section data-testid="request-success" data-variant="plain">
          <span className="kicker">Talep alındı</span>
          <h1 className="page-title" data-testid="request-success-title">
            Talebiniz alındı
          </h1>
          <p className="page-subtitle">
            Ayrıntılar şu anda gösterilemiyor. Talebinizi yeniden göndermeniz gerekmez.
          </p>
          <p style={{ marginTop: 14 }}>
            Talep referansı: <code data-testid="request-success-reference">{referenceFromId(id)}</code>
          </p>
          <div className="inline-actions" style={{ marginTop: 24 }}>
            <Link className="btn btn-primary" href="/">
              Ana sayfaya dön
            </Link>
          </div>
        </section>
      </div>
    </main>
  );
}

function GuestReceipt({ id }: { id: string }) {
  return (
    <main id="icerik">
      <div className="page-narrow">
        <section data-testid="request-success" data-variant="guest">
          <span className="kicker">Talep alındı</span>
          <h1 className="page-title" data-testid="request-success-title">
            Talebiniz alındı
          </h1>
          <p className="page-subtitle">
            Talebiniz işleme alındı. Gelişmeleri hesabınızı etkinleştirdikten sonra takip
            edebilirsiniz.
          </p>
          <p style={{ marginTop: 14 }}>
            Talep referansı: <code data-testid="request-success-reference">{referenceFromId(id)}</code>
          </p>
          <GuestActivationNote />
          <div className="inline-actions" style={{ marginTop: 24 }}>
            <Link className="btn btn-primary" href="/">
              Ana sayfaya dön
            </Link>
          </div>
        </section>
      </div>
    </main>
  );
}

function CustomerReceipt({
  request,
  autoPublishEnabled,
}: {
  request: CustomerServiceRequestDetail;
  autoPublishEnabled: boolean;
}) {
  const reference = request.requestNumber ?? referenceFromId(request.id);
  // A lead the customer has since released to the market is an ordinary
  // request again and is worded by its status below.
  const lead = request.showcaseLead && !request.showcaseLead.releasedAt ? request.showcaseLead : null;
  // `verify` is the API's explicit word that the request waits for the
  // customer's own proof of their number — never inferred from SUBMITTED,
  // which is also what a request waiting for an operator says.
  const variant = lead
    ? 'targeted'
    : request.status === 'APPROVED'
      ? 'published'
      : request.awaitingPhoneVerification === true
        ? 'verify'
        : 'review';

  return (
    <main id="icerik">
      <div className="page-narrow">
        <section data-testid="request-success" data-variant={variant}>
          {variant === 'targeted' && lead ? (
            <>
              <span className="kicker">Talep iletildi</span>
              <h1 className="page-title" data-testid="request-success-title">
                Talebiniz {lead.provider.businessName} işletmesine iletildi
              </h1>
              <p className="page-subtitle">
                Talebiniz yalnız seçtiğiniz işletmeye gönderildi; genel pazara açılmadı ve başka
                hizmet verenler görmez. İşletme size {lead.slaHours} saat içinde dönüş yapmayı
                taahhüt etti.
              </p>
            </>
          ) : variant === 'verify' ? (
            <>
              <span className="kicker">Talep alındı</span>
              <h1 className="page-title" data-testid="request-success-title">
                {VERIFY_PHONE_TITLE}
              </h1>
              <p className="page-subtitle">
                Talebiniz kaydedildi, ancak hizmet verenlere iletilmesi için{' '}
                {maskPhoneForDisplay(request.customerPhone)} numarasını doğrulamanız gerekiyor.{' '}
                {afterVerificationSentence(autoPublishEnabled)}
              </p>
            </>
          ) : variant === 'published' ? (
            <>
              <span className="kicker">Talep yayınlandı</span>
              <h1 className="page-title" data-testid="request-success-title">
                Talebiniz yayınlandı
              </h1>
              <p
                className="page-subtitle"
                data-testid="request-success-reach"
                data-reach={request.reach?.state ?? 'UNKNOWN'}
              >
                {publishedReceiptText(request)}
              </p>
            </>
          ) : (
            <>
              <span className="kicker">Talep alındı</span>
              <h1 className="page-title" data-testid="request-success-title">
                Talebiniz ön incelemeye gönderildi
              </h1>
              <p className="page-subtitle">
                Onaylandıktan sonra talebiniz yayına alınır ve 14 gün boyunca teklife açık kalır.
              </p>
            </>
          )}
          <p style={{ marginTop: 14 }}>
            Talep referansı: <code data-testid="request-success-reference">{reference}</code>
          </p>
          <div className="inline-actions" style={{ marginTop: 24 }}>
            {variant === 'verify' ? (
              // The existing card on the request's own page; the link carries
              // the request id and nothing else.
              <Link
                className="btn btn-primary"
                href={`/requests/${request.id}/offers#${PHONE_VERIFICATION_ANCHOR}`}
                data-testid="request-success-verify-cta"
              >
                Telefonumu doğrula
              </Link>
            ) : (
              <Link className="btn btn-primary" href={`/requests/${request.id}/offers`}>
                Teklifleri görüntüle
              </Link>
            )}
            <Link className="btn btn-secondary" href="/requests/my">
              Taleplerim
            </Link>
            <Link className="btn btn-secondary" href="/categories">
              Kategorilere dön
            </Link>
          </div>
        </section>
      </div>
    </main>
  );
}

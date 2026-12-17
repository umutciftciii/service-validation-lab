import { PROVIDER_INVITE_PATH } from '../modules/provider-invites/provider-invites.constants';
import { getAdminAppBaseUrl } from '../modules/users/admin-invite.constants';
import { publicWebUrl } from './public-urls';

/**
 * The web application's routes, as the API knows them.
 *
 * Every link this service mails is built here rather than assembled at the call
 * site, for one reason: a route that changes has to break the build, not a link
 * in somebody's inbox. Each function below corresponds to a page that exists in
 * apps/web/app — there is no route in this file that the web application does
 * not serve.
 *
 * Paths are literals owned by this repository; only query values are dynamic,
 * and they go through URLSearchParams (see publicWebUrl) so a token can never
 * break out of the parameter it is in.
 */

/** Where a reset link lands. `apps/web/app/sifre-sifirla`. */
export const PASSWORD_RESET_PATH = '/sifre-sifirla';

/** Where a verification link lands. `apps/web/app/e-posta-dogrula`. */
export const EMAIL_VERIFICATION_PATH = '/e-posta-dogrula';

/**
 * The contact-sharing disclosure this repository serves itself.
 * `apps/web/app/sozlesmeler/iletisim-paylasimi`.
 *
 * It exists so the platform's own default is a text that provably exists: the
 * page is in the repository, versioned with it, and served by the same origin
 * the customer is already on. A deployment with its own published legal page
 * points CONTACT_DISCLOSURE_URL at it instead.
 */
export const CONTACT_DISCLOSURE_PATH = '/sozlesmeler/iletisim-paylasimi';

export function contactDisclosureUrl(): string {
  return publicWebUrl(CONTACT_DISCLOSURE_PATH);
}

/**
 * Where a provider application invitation lands.
 * `apps/web/app/provider-invite/[token]`.
 *
 * The only link in this file whose secret is a *path segment* rather than a
 * query value. That is a deliberate difference from the reset and verification
 * links: this URL is handed to a business by an operator — pasted into a
 * message, read aloud, retyped — and a path reads as an address while a query
 * string reads as machinery somebody may helpfully trim. It is encoded here so
 * a token can no more break out of its segment than out of a parameter.
 */
export function providerInviteUrl(rawToken: string): string {
  return publicWebUrl(`${PROVIDER_INVITE_PATH}/${encodeURIComponent(rawToken)}`);
}

export function passwordResetUrl(rawToken: string): string {
  return publicWebUrl(PASSWORD_RESET_PATH, { token: rawToken });
}

export function emailVerificationUrl(rawToken: string): string {
  return publicWebUrl(EMAIL_VERIFICATION_PATH, { token: rawToken });
}

/** The customer's own account page. `apps/web/app/account/profile`. */
export function customerAccountUrl(): string {
  return publicWebUrl('/account/profile');
}

/**
 * Where a customer starts a new request: the service catalogue.
 *
 * There is no "new request" form to link to directly — a request is always
 * created from the category the customer picked, and the form's shape depends
 * on it. This is the same destination every "Talep oluştur" control on the site
 * points at.
 */
export function customerNewRequestUrl(): string {
  return publicWebUrl('/categories');
}

/** One conversation; both sides open it at the same address. `apps/web/app/mesajlar/[threadId]`. */
export function messageThreadUrl(threadId: string): string {
  return publicWebUrl(`/mesajlar/${encodeURIComponent(threadId)}`);
}

/** The customer's request, with its offers. `apps/web/app/requests/[id]/offers`. */
export function customerRequestUrl(requestId: string): string {
  return publicWebUrl(`/requests/${encodeURIComponent(requestId)}/offers`);
}

/** The provider's own dashboard, and the page a signed-out provider is sent to. */
export function providerAccountUrl(): string {
  return publicWebUrl('/providers/me');
}

/** The application form, for somebody without an account. `apps/web/app/providers/register`. */
export function providerRegisterUrl(): string {
  return publicWebUrl('/providers/register');
}

/** `apps/web/app/providers/[id]/edit`. Only reachable by the application's owner. */
export function providerProfileUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/edit`);
}

/** The provider's matching-request list. `apps/web/app/providers/[id]/requests`. */
export function providerRequestsUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/requests`);
}

/** One matching request. `apps/web/app/providers/[id]/requests/[requestId]`. */
export function providerRequestUrl(providerId: string, requestId: string): string {
  return publicWebUrl(
    `/providers/${encodeURIComponent(providerId)}/requests/${encodeURIComponent(requestId)}`,
  );
}

/** One of the provider's own offers. `apps/web/app/providers/[id]/offers/[offerId]`. */
export function providerOfferUrl(providerId: string, offerId: string): string {
  return publicWebUrl(
    `/providers/${encodeURIComponent(providerId)}/offers/${encodeURIComponent(offerId)}`,
  );
}

/** The provider's credit balance and history. `apps/web/app/providers/[id]/credits`. */
export function providerCreditsUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/credits`);
}

/**
 * Where a customer opens a support ticket. `apps/web/app/destek`.
 *
 * The removal notice points here for an objection rather than at any ticket:
 * there is none yet, and whether to open one is the customer's decision.
 */
export function customerSupportUrl(): string {
  return publicWebUrl('/destek');
}

/**
 * Where a provider opens a support ticket — the same `apps/web/app/destek`,
 * which serves the hizmet veren desk to a provider account. The status notices
 * (PROVIDER-STATUS-001) point here for a question or a review request.
 */
export function providerSupportUrl(): string {
  return publicWebUrl('/destek');
}

/** The customer's own support ticket. `apps/web/app/destek/[ticketId]`. */
export function customerSupportTicketUrl(ticketId: string): string {
  return publicWebUrl(`/destek/${encodeURIComponent(ticketId)}`);
}

/**
 * One ticket in the operator queue. `apps/admin/app/support/[id]`.
 *
 * One of the links in this file that are *not* on the web application (the
 * others are the `admin*` functions below), and
 * it is here rather than in a file
 * of its own because the rule the module comment states applies to it
 * unchanged: the path is a literal this repository owns, and a route that
 * moves has to break the build rather than a link in an operator's inbox. It
 * is used by exactly the two support notifications that go to the support
 * mailbox — a customer is never sent here.
 */
export function adminSupportTicketUrl(ticketId: string): string {
  return `${getAdminAppBaseUrl()}/support/${encodeURIComponent(ticketId)}`;
}

/** The contact-form messages in the operator panel. `apps/admin/app/support/contact`. */
export function adminContactMessagesUrl(): string {
  return `${getAdminAppBaseUrl()}/support/contact`;
}

/**
 * One request in the operator panel. `apps/admin/app/requests/[id]`.
 *
 * The same rule as the ticket link above, for the same audience: it is used by
 * the one notice a new request report sends to the support mailbox, and a
 * customer or a provider is never sent here.
 */
export function adminRequestUrl(requestId: string): string {
  return `${getAdminAppBaseUrl()}/requests/${encodeURIComponent(requestId)}`;
}

/**
 * Where a staff account's reset link lands. `apps/admin/app/sifre-sifirla`.
 *
 * ADMIN-AUTH-001: an operator who forgot a password resets it on the panel
 * they sign in to, and lands on the panel's own sign-in screen afterwards —
 * never on the marketplace's, which does not serve staff. Which of the two
 * links an account is sent is decided by the account's role, not by which
 * form asked for it, so the request itself still says nothing about the
 * address. The token is a query value, as on the web link, and goes through
 * URLSearchParams for the same reason.
 */
export const ADMIN_PASSWORD_RESET_PATH = '/sifre-sifirla';

export function adminPasswordResetUrl(rawToken: string): string {
  const url = new URL(`${getAdminAppBaseUrl()}${ADMIN_PASSWORD_RESET_PATH}`);
  url.search = new URLSearchParams({ token: rawToken }).toString();
  return url.toString();
}

// ───────────────────────────── provider reviews ─────────────────────────────

/**
 * The customer's review form for one completed request.
 * `apps/web/app/requests/[id]/degerlendir`.
 */
export function customerReviewUrl(requestId: string): string {
  return publicWebUrl(`/requests/${encodeURIComponent(requestId)}/degerlendir`);
}

/** The provider's own review list. `apps/web/app/providers/[id]/degerlendirmeler`. */
export function providerReviewsUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/degerlendirmeler`);
}

/**
 * One review in the operator panel. `apps/admin/app/provider-reviews/[id]`.
 *
 * Support-inbox notices only, on the same rule as `adminRequestUrl` above: a
 * customer or a provider is never sent here.
 */
export function adminProviderReviewUrl(reviewId: string): string {
  return `${getAdminAppBaseUrl()}/provider-reviews/${encodeURIComponent(reviewId)}`;
}

// ───────────────────────────── service incidents (REL-002 Faz 4) ─────────────────────────────

/** One service incident in the provider's panel. `apps/web/app/providers/[id]/aksakliklar/[incidentId]`. */
export function providerIncidentUrl(providerId: string, incidentId: string): string {
  return publicWebUrl(
    `/providers/${encodeURIComponent(providerId)}/aksakliklar/${encodeURIComponent(incidentId)}`,
  );
}

/**
 * One service incident in the operator panel. `apps/admin/app/service-incidents/[id]`.
 * Support-inbox notices only, on the same rule as `adminRequestUrl`.
 */
export function adminServiceIncidentUrl(incidentId: string): string {
  return `${getAdminAppBaseUrl()}/service-incidents/${encodeURIComponent(incidentId)}`;
}

/** One provider's reliability in the operator panel. `apps/admin/app/providers/[id]`. Support-inbox only. */
export function adminProviderReliabilityUrl(providerId: string): string {
  return `${getAdminAppBaseUrl()}/providers/${encodeURIComponent(providerId)}#guvenilirlik`;
}

// ───────────────────────────── vitrin, phase two ─────────────────────────────

/** The provider's own vitrin cards and runs. `apps/web/app/providers/[id]/vitrin`. */
export function providerShowcaseUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/vitrin`);
}

/**
 * The provider's inbox of direct vitrin leads.
 * `apps/web/app/providers/[id]/vitrin/talepler`.
 *
 * A page of its own rather than a filter on the matching-request list, because
 * the two read different rows: a direct lead is `SUBMITTED` until its addressee
 * answers it, and the discovery list is `APPROVED` by definition.
 */
export function providerShowcaseLeadsUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/vitrin/talepler`);
}

export function providerShowcaseLeadUrl(providerId: string, leadId: string): string {
  return publicWebUrl(
    `/providers/${encodeURIComponent(providerId)}/vitrin/talepler/${encodeURIComponent(leadId)}`,
  );
}

/** One of the provider's own cards. `apps/web/app/providers/[id]/vitrin/[cardId]`. */
export function providerShowcaseCardUrl(providerId: string, cardId: string): string {
  return publicWebUrl(
    `/providers/${encodeURIComponent(providerId)}/vitrin/${encodeURIComponent(cardId)}`,
  );
}

/** The new-card form. `apps/web/app/providers/[id]/vitrin/yeni`. */
export function providerShowcaseNewCardUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/vitrin/yeni`);
}

/** The vitrin shop. `apps/web/app/providers/[id]/vitrin/paketler`. */
export function providerShowcasePackagesUrl(providerId: string): string {
  return publicWebUrl(`/providers/${encodeURIComponent(providerId)}/vitrin/paketler`);
}

/**
 * Where the customer answers the fallback question.
 * `apps/web/app/requests/[id]/vitrin-karar`.
 *
 * Their own request, on their own account. The link grants nothing — it is a
 * page behind the ordinary customer session, exactly like the offers page — so
 * a forwarded mail hands nobody a decision they could not already make.
 */
export function customerShowcaseDecisionUrl(requestId: string): string {
  return publicWebUrl(`/requests/${encodeURIComponent(requestId)}/vitrin-karar`);
}

/** One card's public page. `apps/web/app/vitrin/[cardId]`. */
export function publicShowcaseCardUrl(cardId: string): string {
  return publicWebUrl(`/vitrin/${encodeURIComponent(cardId)}`);
}

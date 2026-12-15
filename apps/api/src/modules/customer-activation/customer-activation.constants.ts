import { readPublicWebBaseUrl } from '../../common/public-urls';

export const CUSTOMER_ACTIVATION_TOKEN_TTL_HOURS = 72;
export const CUSTOMER_ACTIVATION_PATH = '/activate-customer';

/** The NotificationLog template every mailed activation link is audited under. */
export const CUSTOMER_ACTIVATION_TEMPLATE = 'customer-activation';

/**
 * How often a *mailed* activation link may be produced (TT-ACT-001), on the
 * pattern of email-verification.constants.ts.
 *
 * Inside the cooldown a second trigger — a guest request, a registration that
 * collided with the account, the identity-check button, the sign-in screen's
 * "send it again" — mails nothing and leaves the live link alone. Before this,
 * every trigger voided the link already in the inbox, so the mail a person
 * opened first was often a dead one (2026-12-04 staging incident).
 *
 * A mail the transport refused (NotificationLog FAILED) holds no cooldown and
 * spends no budget: nothing reached the inbox, so asking again must work.
 * The operator's link (`createForCustomer`) is not mailed and is not limited.
 */
export const CUSTOMER_ACTIVATION_RESEND_COOLDOWN_MINUTES = 5;

/** Mailed activation links one account may receive inside the window below. */
export const CUSTOMER_ACTIVATION_MAX_PER_WINDOW = 5;

export const CUSTOMER_ACTIVATION_WINDOW_MINUTES = 24 * 60;

export function customerActivationCooldownStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - CUSTOMER_ACTIVATION_RESEND_COOLDOWN_MINUTES * 60 * 1000);
}

export function customerActivationWindowStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - CUSTOMER_ACTIVATION_WINDOW_MINUTES * 60 * 1000);
}

/**
 * Re-exported rather than reimplemented.
 *
 * This used to be its own copy of "where does the web application live", with
 * its own list of environment variables and its own localhost fallback. Every
 * link the platform mails now comes from one place — see
 * {@link readPublicWebBaseUrl} — so a deployment cannot end up with an
 * activation link on one host and a reset link on another. The variables it
 * reads and the development fallback are unchanged; what is new is that a
 * production deployment has to declare its address instead of silently getting
 * localhost.
 */
export function getWebAppBaseUrl(): string {
  return readPublicWebBaseUrl();
}

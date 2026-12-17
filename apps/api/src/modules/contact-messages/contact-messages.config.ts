import limits from '@taktic/shared/limits.json';

export const CONTACT_MESSAGE_NAME_MAX_LENGTH = limits.contactMessageNameMaxLength;
export const CONTACT_MESSAGE_BODY_MIN_LENGTH = limits.contactMessageBodyMinLength;
/** The same ceiling a support ticket's message has. */
export const CONTACT_MESSAGE_BODY_MAX_LENGTH = limits.supportTicketMessageMaxLength;

export const CONTACT_MESSAGE_PAGE_DEFAULT_SIZE = 25;
export const CONTACT_MESSAGE_PAGE_MAX_SIZE = 100;

/**
 * The IP budget of `POST /contact-messages`: the one write in this product an
 * anonymous visitor can repeat with nothing but free text. It sits behind
 * Turnstile as well. Not a deployment knob.
 */
export const CONTACT_MESSAGE_THROTTLE_TTL_MS = 10 * 60 * 1000;
export const CONTACT_MESSAGE_THROTTLE_LIMIT = 5;

/** Somebody else closed or reopened the message first. */
export const CONTACT_MESSAGE_STATUS_CONFLICT_CODE = 'CONTACT_MESSAGE_STATUS_CONFLICT';

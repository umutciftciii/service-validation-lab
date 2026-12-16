/**
 * The HttpOnly cookie holding the browser's draft token. Its own module because
 * request-drafts.ts is a `'use server'` file and may export only async functions.
 */
export const REQUEST_DRAFT_COOKIE = 'taktic_request_draft';

'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  apiFetch,
  ApiError,
  type CustomerReviewState,
  CustomerServiceRequest,
} from '../../../../lib/api';
import { clientForwardingHeaders } from '../../../../lib/forwarded-for';
import { serviceIssueErrorMessage } from '../../../../lib/service-issue';
import { turnstileHeaders } from '../../../../lib/turnstile';

/**
 * Marks a matched request as delivered. The API only accepts this from the
 * customer who owns the request (or an admin), and only while the request is
 * MATCHED, so nothing here needs to re-check either.
 *
 * Lands on the review screen rather than back on the offers page: the moment
 * the job is done is the moment the customer is asked about it. The review
 * page itself decides what it shows — the form when reviews are on, and a
 * plain "this request is complete" otherwise — so with the feature off this
 * still ends on a page that makes sense. `redirect` throws, so it sits after
 * the revalidations and outside any try/catch.
 */
export async function completeRequestAction(formData: FormData) {
  const requestId = readFormString(formData, 'requestId');

  // M-06: a second tab, a double click or an operator may have moved the
  // request first. The API writes nothing then, and the page says which it was.
  let refused: 'already' | 'closed' | null = null;

  try {
    await apiFetch<CustomerServiceRequest>(`/service-requests/${requestId}/complete`, {
      method: 'POST',
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    refused = readErrorCode(error.body) === 'REQUEST_ALREADY_COMPLETED' ? 'already' : 'closed';
  }

  revalidatePath('/requests/my');
  revalidatePath(`/requests/${requestId}/offers`);
  if (refused) redirect(`/requests/${requestId}/offers?complete=${refused}`);
  redirect(await completionDestination(requestId));
}

/**
 * Where a completed request lands. The review page when the feature is on;
 * the request's own page when it is off, because the review page answers 404
 * then and a customer who just marked a job done must not be shown one.
 * The state read here is the same one the review page reads.
 */
async function completionDestination(requestId: string): Promise<string> {
  try {
    const state = await apiFetch<CustomerReviewState>(`/service-requests/${requestId}/review`);
    if (state.eligibility !== 'disabled') {
      return `/requests/${requestId}/degerlendir`;
    }
  } catch {
    // An unreadable state is not a reason to strand the customer; the
    // offers page is always there.
  }
  return `/requests/${requestId}/offers`;
}

/**
 * Requests a one-time code for the request's phone number.
 *
 * The outcome travels back as a status word in the query string — never the
 * code itself, which the API does not return to anyone. The Turnstile token
 * comes as an argument from the client component that asked the widget for
 * it, and is carried in one header for this one call.
 *
 * The client's forwarded address travels with it, under the same contract
 * the draft path uses (`clientForwardingHeaders`): the API counts codes per
 * address, and without the header every customer would be spending the web
 * server's one budget.
 */
export async function sendPhoneCodeAction(requestId: string, turnstileToken: string | null) {
  const status = await callVerificationApi(`/service-requests/${requestId}/phone-verification`, undefined, {
    headers: { ...(await clientForwardingHeaders()), ...turnstileHeaders(turnstileToken) },
  });

  revalidatePath(`/requests/${requestId}/offers`);
  redirect(`/requests/${requestId}/offers?verification=${status}`);
}

export async function verifyPhoneCodeAction(formData: FormData) {
  const requestId = readFormString(formData, 'requestId');
  const code = readFormString(formData, 'code').trim();
  const status = await callVerificationApi(
    `/service-requests/${requestId}/phone-verification/verify`,
    { code },
    // Same address on the verify, so the audit row names the client.
    { headers: await clientForwardingHeaders() },
  );

  revalidatePath('/requests/my');
  revalidatePath(`/requests/${requestId}/offers`);
  redirect(`/requests/${requestId}/offers?verification=${status}`);
}

/** Maps the API result onto a small, safe vocabulary the page can render. */
async function callVerificationApi(
  path: string,
  body?: Record<string, string>,
  init: { headers?: Record<string, string> } = {},
) {
  try {
    await apiFetch(path, {
      method: 'POST',
      headers: init.headers ?? {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return 'ok';
  } catch (error) {
    if (!(error instanceof ApiError)) {
      throw error;
    }

    if (error.status === 429) return 'rate-limited';
    if (error.status === 400) return 'invalid';
    if (error.status === 409) return 'already-verified';
    // The Turnstile gate, worded on the page from the same short vocabulary:
    // a refused or missing token, and a check that could not be made.
    if (error.status === 403 && /TURNSTILE_/.test(error.body)) return 'challenge-failed';
    if (error.status === 503 && /TURNSTILE_UNAVAILABLE/.test(error.body)) return 'challenge-unavailable';
    return 'failed';
  }
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

/**
 * The customer cancels their own request (PR #118 contract). Allowed until an
 * offer is accepted; the API refuses a matched request with 409 and writes
 * nothing, and this lands the customer back on the page with the reason.
 *
 * The customer is never offered a choice about anyone's credit: the API closes
 * the live offers and gives their credit back on its own, and a matched
 * request — the only kind with a winner — is not theirs to cancel.
 */
export async function cancelOwnRequestAction(formData: FormData) {
  const requestId = readFormString(formData, 'requestId');
  let outcome: 'cancelled' | 'matched' | 'closed' | 'changed' | 'unavailable' = 'cancelled';

  try {
    await apiFetch<CustomerServiceRequest>(`/service-requests/${requestId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  } catch (error) {
    // API-HARDENING-001: an offer's credit could not be given back within the
    // ledger's bound, so the whole cancel was refused and nothing changed. The
    // customer is not told why — it is another business's balance.
    if (!(error instanceof ApiError)) throw error;
    const code = readErrorCode(error.body);
    if (code === 'CREDIT_BALANCE_LIMIT_EXCEEDED' || error.status === 429 || error.status >= 500) {
      outcome = 'unavailable';
    } else if (error.status !== 409) {
      throw error;
    } else if (code === 'REQUEST_MATCHED_NOT_CANCELLABLE_BY_CUSTOMER') {
      outcome = 'matched';
    } else {
      // Only the first means the request is closed. The other conflicts are an
      // offer or the request moving under the cancel; it may well still be open.
      outcome = code === 'REQUEST_NOT_CANCELLABLE' ? 'closed' : 'changed';
    }
  }

  revalidatePath('/requests/my');
  revalidatePath(`/requests/${requestId}/offers`);
  redirect(`/requests/${requestId}/offers?cancel=${outcome}`);
}

function readErrorCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : null;
  } catch {
    return null;
  }
}

export type ServiceIssueFormState = { error: string | null };

/**
 * REL-002 Faz 3 — the customer reports that the matched provider did not
 * deliver. Everything that decides — ownership, the match, the promised days,
 * the note rule, exactly-once — is the API's; this forwards the form and
 * turns a refusal into the sentence the dialog shows, keeping it open.
 *
 * Success lands on the request page with the outcome in the query string; the
 * page reads the new state (Round 2, or the team's review) from the API.
 */
export async function reportServiceIssueAction(
  _previous: ServiceIssueFormState,
  formData: FormData,
): Promise<ServiceIssueFormState> {
  const requestId = readFormString(formData, 'requestId');
  const note = readFormString(formData, 'note').trim();
  const body = {
    roundId: readFormString(formData, 'roundId'),
    reason: readFormString(formData, 'reason'),
    idempotencyKey: readFormString(formData, 'idempotencyKey'),
    ...(note ? { note } : {}),
  };
  if (!body.reason) {
    return { error: 'Lütfen bir sebep seçin.' };
  }

  let outcome: 'reopened' | 'reopened-review' | 'review';
  try {
    const result = await apiFetch<{ outcome: 'REOPENED' | 'ADMIN_REVIEW'; requestStatus: string }>(
      `/service-requests/${requestId}/service-issue`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    outcome =
      result.outcome === 'ADMIN_REVIEW' ? 'review' : result.requestStatus === 'SUBMITTED' ? 'reopened-review' : 'reopened';
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
      return { error: serviceIssueErrorMessage(readErrorCode(error.body)) };
    }
    return { error: serviceIssueErrorMessage(null) };
  }

  revalidatePath('/requests/my');
  revalidatePath(`/requests/${requestId}/offers`);
  revalidatePath('/mesajlar');
  redirect(`/requests/${requestId}/offers?issue=${outcome}`);
}

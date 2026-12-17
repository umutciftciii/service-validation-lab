'use server';

import { redirect } from 'next/navigation';
import { readApiMessage } from '../api-base';
import { clientForwardingHeaders } from '../../lib/forwarded-for';
import { credentialRefusalOf, turnstileHeaders } from '../../lib/turnstile';
import { accountFetch, readFormString } from './account-fetch';

/**
 * What a customer may do to their own account from its settings. The profile
 * is saved and a verification link asked for here; the password form posts to
 * `/account/password/submit` — see change-password.ts.
 *
 * None carries an account id, and none could use one: the API routes
 * behind them take the account from the session. What travels from this
 * process is the session cookie and the fields that were typed.
 */

export async function updateAccountProfileAction(formData: FormData) {
  const name = readFormString(formData, 'name').trim();
  const phone = readFormString(formData, 'phone').trim();
  // The select always posts the field, and its empty option is how somebody
  // says "no city on file". Sent as an empty string rather than omitted,
  // because the API reads an omitted field as "leave it as it was".
  const city = readFormString(formData, 'city').trim();

  const response = await accountFetch('/account/profile', {
    method: 'PATCH',
    body: JSON.stringify({ name, phone, city }),
  });

  if (!response.ok) {
    const params = new URLSearchParams({ error: '1' });
    const message = await readApiMessage(response);
    if (message) {
      params.set('errorMessage', message);
    }
    redirect(`/account/profile?${params.toString()}`);
  }

  redirect('/account/profile?saved=1');
}

/**
 * M-08: asks for a new verification link. `sent` is the API's word that one
 * really went out — inside the cooldown it sends nothing, and the screen must
 * not claim otherwise. The outcome travels as a word in the query string.
 */
export async function resendEmailVerificationAction(turnstileToken: string | null) {
  let outcome = 'failed';
  try {
    const response = await accountFetch('/auth/email-verification/resend', {
      method: 'POST',
      headers: { ...(await clientForwardingHeaders()), ...turnstileHeaders(turnstileToken) },
    });
    if (response.ok) {
      outcome = ((await response.json()) as { sent?: boolean }).sent === false ? 'cooldown' : 'sent';
    } else {
      const refusal = await credentialRefusalOf(response);
      if (refusal) outcome = RESEND_REFUSALS[refusal];
    }
  } catch {
    outcome = 'failed';
  }

  redirect(`/account/profile?verification=${outcome}#eposta-dogrulama`);
}

const RESEND_REFUSALS = {
  locked: 'rate-limited',
  verification: 'challenge-failed',
  'verification-unavailable': 'challenge-unavailable',
} as const;

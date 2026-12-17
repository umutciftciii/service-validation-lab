'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { applicationFormState, type ApplicationFormState } from '../../../lib/application-errors';
import { readBusinessRegistration } from '../../../lib/business-registration';
import { APPLY_HINT_COOKIE, isProviderClaimEnabled, maskEmail } from '../../../lib/provider-claim';
import { readServiceAreas } from '../../../lib/service-area-payload';
import { appCookieOptions } from '../../session-cookie';

const apiUrl =
  process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * Submits an invited application.
 *
 * The token arrives as a hidden form field and leaves as a JSON body field. It
 * is never appended to the API's query string and never put into a redirect: the
 * link the business was given already spends one path segment on it, and every
 * further place it appeared — a `Referer` header, an access log, an error URL —
 * would be a place a credential outlived the one request that needed it.
 *
 * `categoryIds` is deliberately absent from the payload. Which service this
 * application is for is the invitation's to say; the API's DTO has no field for
 * it, and a body that invents one is refused outright.
 */
export async function submitInvitedApplicationAction(
  _previous: ApplicationFormState,
  formData: FormData,
): Promise<ApplicationFormState> {
  const token = readFormString(formData, 'token').trim();

  if (!token) {
    redirect('/');
  }

  const email = readOptionalFormString(formData, 'email');
  const registration = readBusinessRegistration(formData);

  // The session travels with the submission, like it does on the open form. An
  // invitation followed by a signed-in provider produces an application that
  // account already owns — and one followed by a customer is refused outright,
  // which is far better than quietly recording a guest application under the
  // nose of somebody who is signed in as somebody else.
  const cookieHeader = (await cookies()).toString();

  const response = await fetch(`${apiUrl}/provider-invites/applications`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    cache: 'no-store',
    body: JSON.stringify({
      token,
      businessName: readFormString(formData, 'businessName'),
      contactName: readFormString(formData, 'contactName'),
      phone: readFormString(formData, 'phone'),
      email,
      city: readFormString(formData, 'city'),
      district: readFormString(formData, 'district'),
      addressNote: readOptionalFormString(formData, 'addressNote'),
      description: readOptionalFormString(formData, 'description'),
      serviceAreas: readServiceAreas(formData),
      businessRegistrationType: registration.type,
      businessRegistrationNumber: registration.number,
    }),
  });

  if (!response.ok) {
    // Answered with the form's state: the page, the token's only home, stays as
    // it is and so does everything the applicant entered (H-03).
    return applicationFormState(response.status, await safeReadBody(response));
  }

  // Same as the open application form: the confirmation screen needs to say
  // which mailbox to check, and it learns that from a short-lived cookie rather
  // than from a query string, so no address reaches a URL or a browser history.
  if (isProviderClaimEnabled() && email) {
    (await cookies()).set(
      APPLY_HINT_COOKIE,
      maskEmail(email),
      await appCookieOptions({ path: '/providers/success', maxAge: 600 }),
    );
  }

  redirect('/providers/success');
}

async function safeReadBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

function readOptionalFormString(formData: FormData, key: string) {
  const value = readFormString(formData, key).trim();
  return value ? value : null;
}

'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ApiError, apiFetch, ProviderProfile } from '../../lib/api';
import { applicationFormState, type ApplicationFormState } from '../../lib/application-errors';
import { readBusinessRegistration } from '../../lib/business-registration';
import { APPLY_HINT_COOKIE, isProviderClaimEnabled, maskEmail } from '../../lib/provider-claim';
import { readServiceAreas } from '../../lib/service-area-payload';
import { appCookieOptions } from '../session-cookie';

/**
 * A refusal is answered with the form's state, never a redirect: the page stays
 * as it is, with everything the person entered (H-03). Only the API's answer is
 * read; what was typed is in neither the state nor a URL.
 */
function refusal(error: unknown): ApplicationFormState {
  if (error instanceof ApiError) return applicationFormState(error.status, error.body);
  throw error;
}

export async function createProviderAction(
  _previous: ApplicationFormState,
  formData: FormData,
): Promise<ApplicationFormState> {
  const registration = readBusinessRegistration(formData);
  const payload = {
    ...providerPayload(formData),
    businessRegistrationType: registration.type,
    businessRegistrationNumber: registration.number,
  };

  let provider: ProviderProfile;
  try {
    provider = await apiFetch<ProviderProfile>('/providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (error) {
    return refusal(error);
  }

  // The confirmation screen used to carry the new application's id in its URL.
  // It is gone: the id is not a secret but it is not a credential either, and a
  // link somebody pastes into a chat should not name a record at all. What the
  // screen needs instead — which mailbox to check — travels in a short-lived
  // cookie rather than a query string, so no address of any form ends up in a
  // URL, a browser history or a server log.
  if (isProviderClaimEnabled() && payload.email) {
    (await cookies()).set(
      APPLY_HINT_COOKIE,
      maskEmail(payload.email),
      // Scoped to the one screen that reads it. The options — `Secure`
      // included — come from the shared helper, so this cookie is not a second
      // place deciding whether the connection requires TLS. See
      // session-cookie.ts.
      await appCookieOptions({ path: '/providers/success', maxAge: 600 }),
    );
  }

  redirect('/providers/success');
}

export async function updateProviderAction(
  _previous: ApplicationFormState,
  formData: FormData,
): Promise<ApplicationFormState> {
  const id = readFormString(formData, 'id');

  try {
    await apiFetch<ProviderProfile>(`/providers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(providerPayload(formData)),
    });
  } catch (error) {
    return refusal(error);
  }

  // H-04: the refused application, corrected above, goes back for review. The
  // form carries the field only while the application stands refused.
  if (formData.get('resubmit') === '1') {
    try {
      await apiFetch<ProviderProfile>('/providers/me/application/resubmit', { method: 'POST' });
    } catch (error) {
      // Already back in review — a second tab, or an operator. The panel says
      // where it stands.
      if (!(error instanceof ApiError && error.status === 409)) return refusal(error);
    }
    redirect('/providers/me?application=resubmitted');
  }

  redirect(`/providers/${id}`);
}

function providerPayload(formData: FormData) {
  return {
    businessName: readFormString(formData, 'businessName'),
    contactName: readFormString(formData, 'contactName'),
    phone: readFormString(formData, 'phone'),
    email: readOptionalFormString(formData, 'email'),
    city: readFormString(formData, 'city'),
    district: readFormString(formData, 'district'),
    addressNote: readOptionalFormString(formData, 'addressNote'),
    description: readOptionalFormString(formData, 'description'),
    categoryIds: formData.getAll('categoryIds').filter((value): value is string => typeof value === 'string'),
    serviceAreas: readServiceAreas(formData),
  };
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

function readOptionalFormString(formData: FormData, key: string) {
  const value = readFormString(formData, key).trim();
  return value ? value : null;
}

/**
 * The provider replacing their own business registration (CMP-006 PR-C). Its
 * own route and its own form: the profile save does not carry it.
 */
export async function updateBusinessRegistrationAction(
  _previous: ApplicationFormState,
  formData: FormData,
): Promise<ApplicationFormState> {
  const id = readFormString(formData, 'id');
  const registration = readBusinessRegistration(formData);

  try {
    await apiFetch('/providers/me/business-registration', {
      method: 'PUT',
      body: JSON.stringify(registration),
    });
  } catch (error) {
    return refusal(error);
  }

  redirect(`/providers/${id}?registration=saved`);
}

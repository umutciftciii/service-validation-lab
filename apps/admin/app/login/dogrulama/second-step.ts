import { cookies } from 'next/headers';
import { clientForwardingHeaders } from '../../../lib/forwarded-for';
import { mfaErrorOf } from '../../../lib/mfa';
import { persistSessionCookie } from '../../session-cookie';

const apiUrl = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * Sends the code on (ADMIN-MFA-001). On success the API retires the waiting
 * session's id and issues a new cookie, re-issued here like the sign-in's own.
 */
export async function confirmSecondStep(formData: FormData): Promise<string> {
  const code = formData.get('code');
  const step = formData.get('step');
  const path =
    step === 'mail' ? '/auth/mfa/setup-code' : step === 'enrol' ? '/auth/mfa/enrol' : '/auth/mfa/verify';
  const response = await fetch(`${apiUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: (await cookies()).toString(),
      ...(await clientForwardingHeaders()),
    },
    body: JSON.stringify({ code: typeof code === 'string' ? code : '' }),
    cache: 'no-store',
  });

  // The mailed code opens the set-up, not the panel: no new cookie yet.
  if (response.ok && step === 'mail') return '/login/dogrulama';
  if (response.ok) {
    await persistSessionCookie(response);
    return '/';
  }
  return response.status === 401
    ? '/login?reason=mfa-expired'
    : `/login/dogrulama?error=${mfaErrorOf(response.status)}`;
}

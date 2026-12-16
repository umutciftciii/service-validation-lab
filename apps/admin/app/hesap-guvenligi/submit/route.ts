import { formPostRoute } from '@taktic/shared';
import { cookies } from 'next/headers';
import { clientForwardingHeaders } from '../../../lib/forwarded-for';
import { mfaErrorOf } from '../../../lib/mfa';

const apiUrl = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
const authCookieName = process.env.AUTH_COOKIE_NAME ?? 'taktic_session';

/** `POST /hesap-guvenligi/submit` — the owner starts over with a new authenticator. */
export const POST = formPostRoute(async (formData) => {
  const cookieStore = await cookies();
  const code = formData.get('code');
  const response = await fetch(`${apiUrl}/auth/mfa/authenticator/reset`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: cookieStore.toString(),
      ...(await clientForwardingHeaders()),
    },
    body: JSON.stringify({ code: typeof code === 'string' ? code : '' }),
    cache: 'no-store',
  });

  if (!response.ok) {
    return response.status === 401 ? '/login?reason=session-expired' : `/hesap-guvenligi?error=${mfaErrorOf(response.status)}`;
  }
  // Every session of the account has ended, this one included.
  cookieStore.delete(authCookieName);
  return '/login?reason=mfa-reset';
}, '/hesap-guvenligi');

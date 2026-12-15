import { apiUrl } from '../../api-base';
import { clientForwardingHeaders } from '../../../lib/forwarded-for';
import { credentialRefusalOf, readTurnstileFormToken, turnstileHeaders } from '../../../lib/turnstile';

/**
 * "Send my activation link again" (TT-ACT-001). Always lands on the same
 * confirmation, for the reason the password reset beside it does: the API
 * answers one 202 whether or not the address belongs to an account waiting
 * for activation, and a different screen here — even for a transport failure —
 * would put back the answer the API withholds.
 *
 * The security check and the throttle are the exception, as there: the API
 * refuses those before it looks at the address, so saying "try again"
 * reveals nothing, and claiming "sent" would leave somebody waiting for a
 * mail that is not coming.
 */
export async function requestActivationResend(formData: FormData): Promise<string> {
  const email = readFormString(formData, 'email').trim();

  if (email) {
    try {
      const response = await fetch(`${apiUrl}/auth/activation/resend`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(await clientForwardingHeaders()),
          ...turnstileHeaders(readTurnstileFormToken(formData)),
        },
        body: JSON.stringify({ email }),
        cache: 'no-store',
      });
      const refusal = await credentialRefusalOf(response);
      if (refusal) {
        return `/login/aktivasyon?error=${refusal}`;
      }
    } catch {
      // Deliberately swallowed; see above.
    }
  }

  return '/login/aktivasyon?sent=1';
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

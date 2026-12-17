'use server';

import { apiUrl, readApiMessage } from '../api-base';
import { clientForwardingHeaders } from '../../lib/forwarded-for';
import { credentialRefusalOf, turnstileHeaders } from '../../lib/turnstile';

export type ContactFormState = { status: 'idle' | 'sent' } | { status: 'error'; message: string };

const RETRY_LATER = 'Mesajınız gönderilemedi. Bağlantınızı kontrol edip tekrar deneyin.';

/**
 * Sends the public contact form. The API makes every check; its own sentence
 * is shown when it has one. The form stays on screen with what was typed, so a
 * refusal never costs the visitor their message.
 */
export async function sendContactMessageAction(
  submission: { fields: Record<'topic' | 'name' | 'email' | 'message', string>; token: string | null },
): Promise<ContactFormState> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl}/contact-messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(await clientForwardingHeaders()),
        ...turnstileHeaders(submission.token),
      },
      body: JSON.stringify(submission.fields),
      cache: 'no-store',
    });
  } catch {
    return { status: 'error', message: RETRY_LATER };
  }

  if (response.ok) return { status: 'sent' };
  if (response.status === 429) {
    return {
      status: 'error',
      message: 'Kısa sürede çok sayıda mesaj gönderildi. 10 dakika sonra tekrar deneyin.',
    };
  }
  if (await credentialRefusalOf(response.clone())) {
    return {
      status: 'error',
      message: 'Güvenlik doğrulaması tamamlanamadı. Mesajınız duruyor; tekrar göndermeyi deneyin.',
    };
  }
  if (response.status === 400) {
    return { status: 'error', message: (await readApiMessage(response)) ?? RETRY_LATER };
  }
  return { status: 'error', message: RETRY_LATER };
}

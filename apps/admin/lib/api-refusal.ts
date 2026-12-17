/**
 * An API refusal in words the operator can act on (A-04).
 *
 * The API answers with a JSON body; showing it raw, or falling to the error
 * page, tells the operator nothing. A refusal is put into words in this order:
 * the sentence this screen wrote for the code, the API's own sentence when it
 * is a Turkish one, then the caller's fallback. English
 * validation and framework texts never reach the screen.
 *
 * Read structurally, so it stays free of Next and of `lib/api`.
 */

export type ApiRefusal = { status: number; code: string | null; message: string | null };

/** Null for anything that is not an API answer (a network failure, a redirect). */
export function readRefusal(error: unknown): ApiRefusal | null {
  const candidate = error as { status?: unknown; body?: unknown } | null;
  if (!candidate || typeof candidate.status !== 'number' || typeof candidate.body !== 'string') return null;

  try {
    const body = JSON.parse(candidate.body) as { code?: unknown; message?: unknown } | null;
    return {
      status: candidate.status,
      code: typeof body?.code === 'string' ? body.code : null,
      message: readMessage(body?.message),
    };
  } catch {
    return { status: candidate.status, code: null, message: null };
  }
}

/** One sentence of a body: the message, or — a validation answer — the first Turkish one of its list. */
function readMessage(message: unknown): string | null {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return null;
  return message.find((item): item is string => typeof item === 'string' && isOperatorSentence(item)) ?? null;
}

/**
 * Whether an API message is written for a reader of this panel. The API writes
 * its operator-facing sentences in Turkish and its internal ones in English;
 * a Turkish letter is what tells them apart. A Turkish sentence without one
 * loses to the fallback, which is the safe way to be wrong.
 */
function isOperatorSentence(message: string): boolean {
  return /[çğıöşüÇĞİÖŞÜ]/.test(message);
}

export function refusalSentence(
  refusal: ApiRefusal,
  fallback: string,
  byCode: Readonly<Record<string, string>> = {},
): string {
  if (refusal.code && Object.prototype.hasOwnProperty.call(byCode, refusal.code)) {
    return byCode[refusal.code]!;
  }
  if (refusal.status >= 400 && refusal.status < 500 && refusal.message && isOperatorSentence(refusal.message)) {
    return refusal.message;
  }
  return fallback;
}

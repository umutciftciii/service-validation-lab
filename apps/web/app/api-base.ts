import { customerSentence } from '../lib/customer-sentence';

/**
 * Where the server components and server actions reach the API.
 *
 * The same three-step resolution every route in this app already used, lifted
 * into one module so a new page cannot quietly pick a different default.
 */
export const apiUrl =
  process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * The API's own sentence for a refusal, or null when it did not write one for
 * a reader — a validator's English, the framework's, a body that is no JSON —
 * and the caller words it instead (M-09).
 */
export async function readApiMessage(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    if (!text) {
      return null;
    }

    try {
      const parsed = JSON.parse(text) as { message?: unknown };
      return customerSentence(Array.isArray(parsed?.message) ? parsed.message[0] : parsed?.message);
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

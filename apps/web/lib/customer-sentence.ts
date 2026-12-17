/**
 * Whether an API message may be shown to a person as it is (M-09).
 *
 * The API writes its own refusals in Turkish, for the screen. Three kinds of
 * message are not that: what class-validator says about a body
 * ("customerEmail must be an email"), what the framework says about itself
 * ("ThrottlerException: Too Many Requests"), and the internal sentences of
 * services that never expected a reader ("Service request not found"). All
 * three are English, so that is what is asked — and a refusal that fails the
 * question is worded by the form instead.
 */
// No word here is also a Turkish one: "not", "on" and "can" are, so they are left out.
const ENGLISH =
  /\b(must|should|cannot|required|invalid|unknown|duplicate|missing|property|exception|error|forbidden|unauthorized|denied|bad request|too many|not found|already|is|was|were|be|the|and|while|with)\b/i;

/** The message when it is a sentence for the reader, otherwise null. */
export function customerSentence(message: unknown): string | null {
  if (typeof message !== 'string') {
    return null;
  }
  const trimmed = message.trim();
  return trimmed && !ENGLISH.test(trimmed) ? trimmed : null;
}

/** The body fields of a request, as class-validator names them, and what to say about each. */
const REQUEST_FIELD_SENTENCES: ReadonlyArray<[RegExp, string]> = [
  [/^customerEmail\b/, 'Geçerli bir e-posta adresi girin.'],
  [/^customerPhone\b|^Customer phone\b/, 'Geçerli bir telefon numarası girin.'],
  [/^customerName\b|^Customer name\b/, 'Adınızı ve soyadınızı girin.'],
  [/^city\b/i, 'İl seçin.'],
  [/^district\b/i, 'İlçe seçin.'],
  [/^neighborhood\b/i, 'Mahalle seçimini kontrol edin.'],
  [/^budget/i, 'Bütçe tutarlarını kontrol edin; en az 1 TL olmalı.'],
  [/^preferredDate/, 'Tercih ettiğiniz tarihleri kontrol edin.'],
  [/^description\b/, 'Açıklamayı kontrol edin.'],
  [/^answers\b/, 'Hizmetle ilgili soruların yanıtlarını kontrol edin.'],
];

/** A request form's sentence for a code-less message: the API's own, or the field's. */
export function requestSentence(message: unknown): string | null {
  const own = customerSentence(message);
  if (own || typeof message !== 'string') {
    return own;
  }
  return REQUEST_FIELD_SENTENCES.find(([pattern]) => pattern.test(message.trim()))?.[1] ?? null;
}

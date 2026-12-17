/**
 * N-02 — a link into the support form that already says what it is about.
 *
 * The address carries a number, never words: the form writes the sentence, so
 * a crafted link cannot put text of its own in somebody's ticket. The person
 * can still change the subject before sending.
 */

const MATCH = 'talep';
const INCIDENT = 'aksaklik';
const REFERENCE = /^#?[A-Z0-9-]{4,40}$/i;

export function matchSupportHref(requestReference: string): string {
  return `/destek/yeni?${new URLSearchParams({ [MATCH]: requestReference })}`;
}

export function incidentSupportHref(incidentNumber: string): string {
  return `/destek/yeni?${new URLSearchParams({ [INCIDENT]: incidentNumber })}`;
}

export type SupportSubjectQuery = { talep?: string | string[]; aksaklik?: string | string[] };

/** The part of the query that is a real reference; it survives sign-in. */
export function supportReferenceQuery(query: SupportSubjectQuery): Record<string, string> {
  for (const key of [MATCH, INCIDENT] as const) {
    const value = query[key];
    if (typeof value === 'string' && REFERENCE.test(value)) return { [key]: value };
  }
  return {};
}

export function initialSupportSubject(query: SupportSubjectQuery): string {
  const reference = supportReferenceQuery(query);
  if (reference[MATCH]) return `Eşleşmeyle ilgili sorun: ${reference[MATCH]}`;
  if (reference[INCIDENT]) return `Hizmet aksaklığı bildirimi: ${reference[INCIDENT]}`;
  return '';
}

import catalog from '@taktic/shared/rejection-reasons.json';

/**
 * D3 — the standard reasons an application or a request is refused for.
 *
 * An operator picks one from this closed list, and its label and next step are
 * the only thing the applicant or the customer is told about why. Anything the
 * operator writes in their own words (`rejectionReason`, `moderationNote`)
 * stays on the admin screens.
 *
 * The catalogue lives in `packages/shared` so the admin form offers exactly
 * what the API accepts; the JSON is imported rather than the package's
 * TypeScript entry point for the reason `service-request-limits.ts` documents.
 */
export type RejectionSubject = keyof typeof catalog;

/** What the person refused is shown. Deliberately without the code. */
export type PublicRejection = { label: string; nextStep: string };

export function rejectionCodes(subject: RejectionSubject): string[] {
  return Object.keys(catalog[subject]);
}

/** NULL for a refusal older than the list, and for a code this build does not know. */
export function publicRejection(subject: RejectionSubject, code: string | null | undefined): PublicRejection | null {
  const entries = catalog[subject] as Record<string, PublicRejection>;
  if (!code || !Object.hasOwn(entries, code)) return null;
  const { label, nextStep } = entries[code]!;
  return { label, nextStep };
}

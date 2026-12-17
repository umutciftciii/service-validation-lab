import catalog from '../../../packages/shared/rejection-reasons.json';

/**
 * D3: the standard reasons an application or a request is refused for, from
 * the file the API validates against. The label and the next step are exactly
 * what the applicant or the customer reads.
 */
export type RejectionReasonOption = { code: string; label: string; nextStep: string };

export function rejectionReasonOptions(subject: keyof typeof catalog): RejectionReasonOption[] {
  return Object.entries(catalog[subject]).map(([code, reason]) => ({ code, ...reason }));
}

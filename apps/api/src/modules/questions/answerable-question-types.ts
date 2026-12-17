import { ServiceRequestQuestionType } from '@prisma/client';

/**
 * Question types a request form cannot ask yet (M-01).
 *
 * IMAGE has no upload behind it: the form drew a text box for it. Until the
 * upload exists (backlog N-09) such a question stays in the category for the
 * admin, but no public form shows it, no request owes it an answer, and no new
 * one can be created.
 */
const UNANSWERABLE_QUESTION_TYPES: ReadonlySet<ServiceRequestQuestionType> = new Set([
  ServiceRequestQuestionType.IMAGE,
]);

export function isAnswerableQuestionType(type: ServiceRequestQuestionType): boolean {
  return !UNANSWERABLE_QUESTION_TYPES.has(type);
}

/** The same rule as a query filter, for the public form. */
export const answerableQuestionWhere = { type: { notIn: [...UNANSWERABLE_QUESTION_TYPES] } };

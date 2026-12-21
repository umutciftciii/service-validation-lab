/** The one column of the question an answer's words are read from. */
export const ANSWER_QUESTION_SELECT = { select: { options: true } } as const;

/**
 * A request answer as words. A SELECT / MULTI_SELECT answer is an option key
 * (or a list of them); the label is looked up on the question's current options
 * and the key itself is the fallback for an option that has since been removed
 * — the customer did choose it, and a blank would say they chose nothing.
 *
 * Every screen that prints an answer reads this: the customer's, the
 * business's and the operator's say "Arıza", never the key `ariza`.
 */
export function answerDisplayValue(value: unknown, options: unknown): string {
  const labels = new Map<string, string>(
    Array.isArray(options)
      ? (options as Array<{ key?: unknown; label?: unknown } | null>).flatMap((option) =>
          option && typeof option.key === 'string'
            ? [[option.key, typeof option.label === 'string' ? option.label : option.key] as [string, string]]
            : [],
        )
      : [],
  );
  const word = (item: unknown) =>
    typeof item === 'string' ? (labels.get(item) ?? item) : String(item);

  if (Array.isArray(value)) return value.map(word).join(', ');
  if (typeof value === 'boolean') return value ? 'Evet' : 'Hayır';
  if (value === null || value === undefined) return '';
  return word(value);
}

/** The answer with its words added and the question it was read with left out. */
export function withAnswerDisplay<T extends { value: unknown; question: { options: unknown } }>({
  question,
  ...answer
}: T): Omit<T, 'question'> & { displayValue: string } {
  return { ...answer, displayValue: answerDisplayValue(answer.value, question.options) };
}

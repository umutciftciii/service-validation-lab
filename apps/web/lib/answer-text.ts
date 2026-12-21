/**
 * A request answer as the screens print it. The API sends the words
 * (`displayValue`: "Arıza", not the option key `ariza`); the raw value is the
 * fallback for an API older than the field.
 */
export function answerText(answer: { value: unknown; displayValue?: string }): string {
  if (answer.displayValue) return answer.displayValue;
  const { value } = answer;
  if (value === null || value === undefined || value === '') return '-';
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : '-';
  if (typeof value === 'boolean') return value ? 'Evet' : 'Hayır';
  return String(value);
}

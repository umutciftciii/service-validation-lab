/** What a form that keeps its input gets back from its action (`components/refusal-form.tsx`). */
export type RefusalFormState = {
  kind: 'idle' | 'saved' | 'refused';
  message?: string;
  /** The field the refusal is about; without one it is said under the form. */
  field?: string;
  /** Successful saves so far: the form is drawn again after each. */
  saves: number;
};

export const REFUSAL_FORM_IDLE: RefusalFormState = { kind: 'idle', saves: 0 };

export function savedState(previous: RefusalFormState): RefusalFormState {
  return { kind: 'saved', saves: previous.saves + 1 };
}

export function refusedState(previous: RefusalFormState, message: string, field?: string): RefusalFormState {
  return { kind: 'refused', message, field, saves: previous.saves };
}

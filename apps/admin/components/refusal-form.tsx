'use client';

import { createContext, Fragment, startTransition, useActionState, useContext, type FormEvent, type ReactNode } from 'react';
import { REFUSAL_FORM_IDLE, type RefusalFormState } from '../lib/refusal-form-state';

/**
 * A form whose refusal is shown where it was sent from, with everything that
 * was typed still in it (A-04, A-05).
 *
 * React empties an uncontrolled form once its `action` settles, refused or
 * not. So the submission is started here instead: the same server action, the
 * same FormData (the pressed button's name and value included, which is how a
 * confirmation proof travels), without the reset. The `action` prop stays for
 * a page without JavaScript.
 *
 * A saved form is drawn again from the page's fresh data — or empty, when it
 * creates something.
 */

type FormAction = (previous: RefusalFormState, formData: FormData) => Promise<RefusalFormState>;

const RefusalContext = createContext<RefusalFormState>(REFUSAL_FORM_IDLE);
const PendingContext = createContext(false);

export function RefusalForm({
  action,
  className,
  children,
  savedMessage,
  testId,
}: {
  action: FormAction;
  className?: string;
  children: ReactNode;
  savedMessage?: string;
  testId?: string;
}) {
  const [state, dispatch, pending] = useActionState(action, REFUSAL_FORM_IDLE);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const formData = new FormData(event.currentTarget, submitter);
    startTransition(() => dispatch(formData));
  }

  return (
    <form action={dispatch} onSubmit={submit} className={className} aria-busy={pending || undefined} data-testid={testId}>
      <RefusalContext.Provider value={state}>
        <PendingContext.Provider value={pending}>
          <Fragment key={state.saves}>{children}</Fragment>
        </PendingContext.Provider>
      </RefusalContext.Provider>
      {state.kind === 'refused' && !state.field ? (
        <p className="notice notice-error" role="alert" data-testid={testId ? `${testId}-error` : undefined}>
          {state.message}
        </p>
      ) : null}
      {state.kind === 'saved' && savedMessage ? (
        <p className="notice notice-success" role="status" data-testid={testId ? `${testId}-saved` : undefined}>
          {savedMessage}
        </p>
      ) : null}
    </form>
  );
}

/** The refusal of one field, drawn inside its label. */
export function FieldRefusal({ field }: { field: string }) {
  const state = useContext(RefusalContext);
  if (state.kind !== 'refused' || state.field !== field) return null;
  return (
    <span className="field-refusal" role="alert" data-testid={`field-refusal-${field}`}>
      {state.message}
    </span>
  );
}

/** The form's plain submit button; closed while a submission is running. */
export function RefusalSubmit({ className, children }: { className: string; children: ReactNode }) {
  const pending = useContext(PendingContext);
  return (
    <button className={className} type="submit" disabled={pending}>
      {pending ? 'Kaydediliyor…' : children}
    </button>
  );
}

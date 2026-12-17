'use client';

import { createContext, useActionState, useContext, useEffect, useRef, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { IDLE_APPLICATION_STATE, type ApplicationField, type ApplicationFormState } from '../../lib/application-errors';

const ErrorsContext = createContext<ApplicationFormState>(IDLE_APPLICATION_STATE);

const errorId = (name: ApplicationField) => `application-error-${name}`;

/**
 * A provider form that survives being refused (H-03).
 *
 * The action answers a refusal with a state instead of a redirect, so the page
 * is never rebuilt and every field keeps what was entered. React resets an
 * uncontrolled form once its action ends, whatever the action answered; the
 * listener below refuses that — nothing on these forms is a reset button, and
 * a successful submission leaves the page. It is a native listener because
 * React resets during its commit, while its own event handlers are switched off.
 *
 * Each {@link FieldError} inside reads its own sentence from the context. The
 * controls are marked after the render rather than by each field component,
 * because most of them are drawn by the server.
 */
export function ApplicationForm({
  action,
  className,
  id,
  children,
}: {
  action: (previous: ApplicationFormState, formData: FormData) => Promise<ApplicationFormState>;
  className: string;
  id?: string;
  children: ReactNode;
}) {
  const [state, formAction] = useActionState(action, IDLE_APPLICATION_STATE);
  const formRef = useRef<HTMLFormElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const form = formRef.current;
    const keep = (event: Event) => event.preventDefault();
    form?.addEventListener('reset', keep);
    return () => form?.removeEventListener('reset', keep);
  }, []);

  useEffect(() => {
    const form = formRef.current;
    if (!form || !state.message) return;

    const marked: Element[] = [];
    for (const name of Object.keys(state.errors) as ApplicationField[]) {
      for (const control of form.querySelectorAll(`[name="${name}"]:not([type="hidden"])`)) {
        control.setAttribute('aria-invalid', 'true');
        control.setAttribute('aria-describedby', errorId(name));
        marked.push(control);
      }
    }

    // The first refused field in the order they are drawn, else the summary.
    const first = form.querySelector<HTMLElement>('[aria-invalid="true"]');
    (first ?? form.querySelector<HTMLElement>('[data-field-error]') ?? summaryRef.current)?.focus();

    return () => {
      for (const control of marked) {
        control.removeAttribute('aria-invalid');
        control.removeAttribute('aria-describedby');
      }
    };
  }, [state]);

  return (
    <form action={formAction} className={className} id={id} ref={formRef}>
      {state.message ? (
        <div
          className="pdash-notice pdash-notice-error notice-prose"
          role="alert"
          tabIndex={-1}
          ref={summaryRef}
          data-testid="application-form-error"
        >
          {state.message}
        </div>
      ) : null}
      <ErrorsContext.Provider value={state}>{children}</ErrorsContext.Provider>
    </form>
  );
}

/** The sentence the last submission was refused with for this field, if any. */
export function FieldError({ name }: { name: ApplicationField }) {
  const sentence = useContext(ErrorsContext).errors[name];
  return sentence ? (
    <span className="field-error" id={errorId(name)} tabIndex={-1} data-field-error={name}>
      {sentence}
    </span>
  ) : null;
}

/** The submit button, held while the form is on its way so one click sends once. */
export function ApplicationSubmit({ className, children, name, value }: {
  className: string;
  children: ReactNode;
  name?: string;
  value?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <button className={className} type="submit" name={name} value={value} disabled={pending} aria-busy={pending}>
      {children}
    </button>
  );
}

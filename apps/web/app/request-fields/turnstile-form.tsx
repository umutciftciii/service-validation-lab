'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  CREDENTIAL_REFUSAL_MESSAGES,
  TURNSTILE_FORM_FIELD,
  type TurnstileAction,
  type TurnstileWebConfig,
} from '../../lib/turnstile';
import { TurnstileSlot, useTurnstile } from './turnstile';

/**
 * Whether React owns the surrounding TurnstileForm yet (FORM-HYDRATION-001).
 *
 * Until it does, the form has no submit handler: a click, or Enter in a field,
 * posts the form natively and without a token, and the API refuses it as a
 * failed verification — the page comes back empty. False on the server and on
 * the hydrating render, so the markup matches; true from the first effect on.
 * `check` is the security check's own place, drawn by the submit button.
 */
const TurnstileFormState = createContext<{ ready: boolean; check: ReactNode }>({ ready: false, check: null });

/**
 * The submit button of a TurnstileForm: disabled until the form can fetch the
 * token it has to carry. A disabled default button also blocks the form's
 * implicit submission, so Enter waits too. Nothing typed is touched — the
 * fields stay editable, and keep their values, while it waits.
 *
 * The security check and its refusal are drawn right above it. Every
 * TurnstileForm has exactly one.
 *
 * With JavaScript off it never enables; the form's notice says why, and the
 * route handler still refuses a post that arrives without a token.
 */
export function TurnstileSubmit({
  className,
  children,
  testId,
}: {
  className?: string;
  children: ReactNode;
  testId?: string;
}) {
  const { ready, check } = useContext(TurnstileFormState);
  return (
    <div className="turnstile-submit">
      {check}
      <button
        className={className}
        type="submit"
        disabled={!ready}
        // Firefox restores a script-set `disabled` across a reload unless told
        // not to, which would put an enabled button back over the server markup.
        // React's types leave `autocomplete` off <button>; the attribute is valid.
        {...({ autoComplete: 'off' } as Record<string, string>)}
        data-testid={testId}
      >
        {children}
      </button>
    </div>
  );
}

/**
 * A plain HTML form that carries a Turnstile token (SEC-AUTH-ABUSE-001).
 *
 * The sign-in, registration and password-reset forms post to fixed route
 * handlers so a form left open across a deploy still works (@taktic/shared's
 * form-post). This keeps that: the form still posts natively, to the same
 * URL. All it adds is one step in front — on submit the browser's own
 * validation has already passed, a fresh token is asked for the one action
 * this form performs, written into a hidden field, and the form is submitted
 * for real. The route handler moves the field into the header the API reads.
 *
 * One challenge per submission and nothing kept: every submit is a new token,
 * because the API refuses a token it has seen. In "interaction-only"
 * appearance a real person normally sees nothing at all; the widget draws in
 * the slot only when Cloudflare needs them, so there is no CAPTCHA loop to
 * walk through on an ordinary sign-in. If no token could be produced the form
 * says so and stays as it was — nothing is posted without one.
 */
export function TurnstileForm({
  turnstile: config,
  turnstileAction,
  action,
  style,
  children,
  testId,
}: {
  turnstile: TurnstileWebConfig;
  turnstileAction: TurnstileAction;
  action: string;
  style?: CSSProperties;
  children: ReactNode;
  testId?: string;
}) {
  const turnstile = useTurnstile(config);
  const tokenRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [challengeFailed, setChallengeFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  // Coming back to this page through the browser's back button restores it
  // from the page cache exactly as it was left — mid-submit. The spent token
  // goes, and the form is usable again.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      submittingRef.current = false;
      setBusy(false);
      if (tokenRef.current) tokenRef.current.value = '';
    }
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    setChallengeFailed(false);
    const form = event.currentTarget;
    try {
      const token = await turnstile.acquire(turnstileAction);
      if (tokenRef.current) tokenRef.current.value = token ?? '';
    } catch {
      submittingRef.current = false;
      setBusy(false);
      setChallengeFailed(true);
      return;
    }
    // `submit()` skips this handler and posts the form as it stands, hidden
    // token included. The page navigates away; nothing here runs after it.
    form.submit();
  }

  // Right above the button that starts it, wherever the form put that button:
  // at the end of the form it sat below the links under the button, off screen.
  const check = (
    <>
      <TurnstileSlot turnstile={turnstile} />
      {challengeFailed ? (
        <div className="auth-screen-error" role="alert" data-testid="turnstile-challenge-failed">
          {CREDENTIAL_REFUSAL_MESSAGES.verification}
        </div>
      ) : null}
    </>
  );

  return (
    <form
      action={action}
      method="post"
      style={style}
      onSubmit={onSubmit}
      aria-busy={busy || undefined}
      data-testid={testId}
      data-turnstile-action={turnstileAction}
    >
      <input ref={tokenRef} type="hidden" name={TURNSTILE_FORM_FIELD} defaultValue="" />
      <noscript>
        <div className="auth-screen-notice" role="status" data-testid="turnstile-noscript">
          Bu formu gönderebilmek için tarayıcınızda JavaScript açık olmalıdır.
        </div>
      </noscript>
      <TurnstileFormState.Provider value={{ ready, check }}>{children}</TurnstileFormState.Provider>
    </form>
  );
}

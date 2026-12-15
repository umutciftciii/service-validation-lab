'use client';

import { useFormStatus } from 'react-dom';
import { retryNotificationAction } from '../app/notifications/actions';
import { ConfirmGate, type ConfirmGateDecision } from './confirm-gate';

/** Mirrors the API's RetryNotificationDto bounds (G11-A, K1). */
const REASON_MIN = 10;
const REASON_MAX = 500;

/**
 * The "Yeniden gönder" control.
 *
 * Rendered only where the API says the row is retryable *and* the server page
 * has decided this session holds NOTIFICATION_RETRY (the permission is never
 * shipped to the client; the page simply does not render the button). It
 * carries no decision of its own: the id and the operator's reason are the
 * entire payload, and the API re-checks eligibility before it does anything.
 *
 * G11-A:
 * - **A reason is required** (K1) and is recorded with the operator's name. It
 *   must not carry an address, a phone number or a link — the API refuses one.
 * - **An uncertain row asks first.** Its first attempt may already have been
 *   delivered, so the operator confirms in a dialog that says so. The repeat is
 *   offered to the provider under the same idempotency key, inside the safe
 *   window, and only if the message is byte-identical — which is why it cannot
 *   produce a second copy; the dialog states that rather than promising
 *   delivery.
 *
 * The double-submit guard is visible: `useFormStatus` disables the button for
 * the whole life of the submission. The server's own conditional update is
 * what makes a second click from another tab or another operator harmless.
 */
export function NotificationRetryButton({
  id,
  returnTo,
  size = 'sm',
  uncertain = false,
  windowEndsAtLabel = null,
}: {
  id: string;
  returnTo: string;
  size?: 'sm' | 'md';
  /** The API's `deliveryCertainty === 'UNCERTAIN'`. */
  uncertain?: boolean;
  /** The API's `retryWindowEndsAt`, formatted by the server page (this is a client file). */
  windowEndsAtLabel?: string | null;
}) {
  return (
    <form
      action={retryNotificationAction}
      className="notification-retry-form"
      data-testid="notification-retry-form"
    >
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <label className="field">
        <span className="field-label">Gerekçe</span>
        <textarea
          name="reason"
          required
          minLength={REASON_MIN}
          maxLength={REASON_MAX}
          rows={2}
          placeholder="Ör. destek talebi #… üzerine; e-posta adresi veya telefon yazmayın"
          data-testid="notification-retry-reason"
        />
      </label>
      {uncertain ? (
        <UncertainRetrySubmit windowEndsAtLabel={windowEndsAtLabel} />
      ) : (
        <RetrySubmit size={size} />
      )}
    </form>
  );
}

function RetrySubmit({ size }: { size: 'sm' | 'md' }) {
  const { pending } = useFormStatus();

  return (
    <button
      className={size === 'sm' ? 'btn btn-secondary btn-sm' : 'btn btn-primary'}
      type="submit"
      disabled={pending}
      aria-disabled={pending}
      data-testid="notification-retry-button"
    >
      {pending ? 'Gönderiliyor…' : 'Yeniden gönder'}
    </button>
  );
}

function UncertainRetrySubmit({ windowEndsAtLabel }: { windowEndsAtLabel: string | null }) {
  function evaluate(): ConfirmGateDecision {
    return {
      proofs: ['notification.retry-uncertain'],
      title: 'Teslimi belirsiz e-posta yeniden gönderilsin mi?',
      tone: 'primary',
      confirmLabel: 'Evet, yeniden gönder',
      consequence: (
        <>
          <p>
            Bu e-postanın ilk denemesi sağlayıcıya ulaşmış ve{' '}
            <strong>teslim edilmiş olabilir</strong>.
          </p>
          <p>
            Yeniden gönderim aynı tekrar anahtarıyla yapılır. Sağlayıcı ilk isteği aldıysa ikinci
            bir kopya göndermez. İçerik ilk denemeden farklıysa gönderim yapılmaz.
          </p>
          {windowEndsAtLabel ? (
            <p className="muted">Güvenli tekrar süresinin bitişi: {windowEndsAtLabel}</p>
          ) : null}
        </>
      ),
    };
  }

  return (
    <ConfirmGate
      triggerLabel="Yeniden gönder"
      triggerClassName="btn btn-secondary btn-sm"
      evaluate={evaluate}
      testId="notification-retry-button"
    />
  );
}

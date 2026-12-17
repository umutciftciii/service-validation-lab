'use client';

import { useEffect, useState, useTransition, type FormEvent } from 'react';
import { TURNSTILE_ACTIONS, type TurnstileWebConfig } from '../../../lib/turnstile';
import { TurnstileSlot, useTurnstile } from '../../request-fields/turnstile';
import { resendEmailVerificationAction } from '../actions';
import { formatWait } from './format-wait';

export const EMAIL_VERIFICATION_ANCHOR = 'eposta-dogrulama';

/**
 * M-08: a new verification link from the customer's own settings.
 *
 * The API sends at most one link every five minutes and a handful a day, and
 * answers when the next one may go out. Until then the button is off and says
 * how long is left, so nobody is told a link is on its way when none is.
 */
export function EmailVerificationResend({
  email,
  resendAt,
  outcome,
  turnstile: config,
}: {
  email: string;
  /** The moment a new link may be asked for, or null when that is now. */
  resendAt: string | null;
  /** The last attempt's outcome, from the query string. */
  outcome: string | null;
  turnstile: TurnstileWebConfig;
}) {
  const turnstile = useTurnstile(config);
  const [sending, startSending] = useTransition();
  const [challengeFailed, setChallengeFailed] = useState(false);
  // The clock is read only in the browser: the server's "now" is a different
  // moment, and markup that counted from it would not match.
  const [now, setNow] = useState<number | null>(null);
  const until = resendAt ? Date.parse(resendAt) : null;

  useEffect(() => {
    setNow(Date.now());
    if (until === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [until]);

  const waitMs = until === null ? 0 : now === null ? null : Math.max(0, until - now);
  const waiting = waitMs !== 0;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || waiting) return;
    setChallengeFailed(false);
    startSending(async () => {
      let token: string | null;
      try {
        token = await turnstile.acquire(TURNSTILE_ACTIONS.emailVerificationResend);
      } catch {
        setChallengeFailed(true);
        return;
      }
      await resendEmailVerificationAction(token);
    });
  }

  const shown = challengeFailed ? 'challenge-failed' : outcome;

  return (
    <section
      className="cdash-detail-card"
      id={EMAIL_VERIFICATION_ANCHOR}
      aria-labelledby="email-verification-heading"
      data-testid="email-verification-card"
    >
      <h2 id="email-verification-heading">E-posta adresinizi doğrulayın</h2>
      <p className="cdash-page-sub" style={{ margin: 0 }}>
        <strong style={{ overflowWrap: 'anywhere' }}>{email}</strong> adresine gönderilen bağlantıyı açarak doğrulayabilirsiniz.
        Bağlantıyı bulamıyorsanız gereksiz (spam) klasörüne bakın ya da yenisini isteyin.
      </p>

      {shown ? (
        <p
          className={`notice${shown === 'sent' ? '' : ' cdash-notice-error'}`}
          role={shown === 'sent' ? 'status' : 'alert'}
          data-testid="email-verification-message"
        >
          {MESSAGES[shown] ?? MESSAGES.failed}
        </p>
      ) : null}

      <form className="inline-actions" onSubmit={onSubmit}>
        <button
          className="cdash-btn cdash-btn-secondary"
          type="submit"
          disabled={sending || waiting || turnstile.status === 'unconfigured'}
          aria-busy={sending || undefined}
          aria-describedby={waiting ? 'email-verification-wait' : undefined}
          data-testid="email-verification-resend"
        >
          {sending ? 'Gönderiliyor…' : 'Doğrulama bağlantısı gönder'}
        </button>
        {waiting ? (
          <span className="help-text" id="email-verification-wait" data-testid="email-verification-wait">
            {waitMs === null
              ? 'Kısa süre önce bir bağlantı gönderildi.'
              : `Yeni bağlantıyı ${formatWait(waitMs)} sonra isteyebilirsiniz.`}
          </span>
        ) : null}
      </form>

      <TurnstileSlot turnstile={turnstile} />
    </section>
  );
}

const MESSAGES: Record<string, string> = {
  sent: 'Yeni doğrulama bağlantısı gönderildi. Bağlantı 7 gün geçerlidir; önceki bağlantılar artık çalışmaz.',
  cooldown:
    'Yeni bağlantı gönderilmedi: kısa süre önce gönderilen bağlantı hâlâ geçerli. Gelen kutunuzu ve gereksiz klasörünü kontrol edin.',
  'rate-limited': 'Çok fazla istek yapıldı. Lütfen bir süre sonra tekrar deneyin.',
  'challenge-failed': 'Güvenlik doğrulaması tamamlanamadı. Lütfen tekrar deneyin.',
  'challenge-unavailable': 'Güvenlik doğrulaması şu anda yapılamıyor. Lütfen birkaç saniye sonra tekrar deneyin.',
  failed: 'Bağlantı şu anda gönderilemedi. Lütfen daha sonra tekrar deneyin.',
};

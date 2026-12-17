import Link from 'next/link';
import { isCredentialRefusal } from '../../lib/turnstile';

/** Where the sign-in screen sends somebody whose account has no password yet. */
export const ACTIVATION_RESEND_PATH = '/login/aktivasyon';

/** `/login?error=…` for a right password on an account that has been closed (U-13). */
export const ACCOUNT_INACTIVE_ERROR = 'inactive';

/**
 * Whether a failed sign-in shows the way to a new activation link (TT-ACT-001).
 *
 * An account the platform opened for a guest request has no password until its
 * activation link is used, so signing in can only fail — and the API answers
 * that exactly like a wrong password, on purpose. The hint therefore follows
 * every ordinary refusal, whoever holds the address: shown only for a
 * password-less account, it would tell anybody which addresses have one.
 *
 * Not after a lock or a failed security check: those are about the attempt,
 * the screen already says what to do, and no activation mail would help. Nor
 * for a closed account, whose password was right.
 */
export function showsActivationHint(error: string | undefined): boolean {
  return Boolean(error) && error !== ACCOUNT_INACTIVE_ERROR && !isCredentialRefusal(error);
}

/** The hint itself: one sentence, one link, the same for every account. */
export function LoginActivationHint() {
  return (
    <p className="auth-screen-notice notice-prose" role="status" data-testid="login-activation-hint">
      Hesabınız talep oluştururken otomatik açıldıysa ve henüz etkinleştirmediyseniz şifreniz yoktur.{' '}
      <Link href={ACTIVATION_RESEND_PATH} style={{ textDecoration: 'underline' }}>
        Etkinleştirme bağlantısını yeniden gönderin
      </Link>
      .
    </p>
  );
}

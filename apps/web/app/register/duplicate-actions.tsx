import Link from 'next/link';
import { ACTIVATION_RESEND_PATH } from '../login/activation-hint';

/**
 * What to do after "already registered" (TT-ACT-001, Board rule 1).
 *
 * A second account is never opened, so the refusal has to point at the one
 * that exists: sign in, reset a forgotten password, or — for an account the
 * platform opened with a guest request — ask for the activation link. The same
 * three ways for every address: which one applies is never disclosed.
 */
export function RegisterDuplicateActions() {
  return (
    <p className="notice-prose" style={{ margin: '6px 0 0' }} data-testid="register-duplicate-actions">
      <Link href="/login" style={{ textDecoration: 'underline' }}>
        Giriş yapın
      </Link>
      , şifrenizi hatırlamıyorsanız{' '}
      <Link href="/sifre-unuttum" style={{ textDecoration: 'underline' }}>
        sıfırlayın
      </Link>
      ; hesabınız talep oluştururken açıldıysa{' '}
      <Link href={ACTIVATION_RESEND_PATH} style={{ textDecoration: 'underline' }}>
        etkinleştirme bağlantısı isteyin
      </Link>
      .
    </p>
  );
}

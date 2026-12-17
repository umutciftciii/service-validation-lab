import Link from 'next/link';
import { BrandMark } from '../../components/brand-mark';
import { isLocalEnvironment } from '../../lib/local-environment';
import {
  CREDENTIAL_REFUSAL_MESSAGES,
  TURNSTILE_ACTIONS,
  isCredentialRefusal,
  readTurnstileWebConfig,
} from '../../lib/turnstile';
import { TurnstileForm, TurnstileSubmit } from '../turnstile';

type LoginPageProps = {
  searchParams: Promise<{ error?: string; reason?: string }>;
};

/** Why the second step, or the security screen, sent somebody back here (ADMIN-MFA-001). */
const MFA_NOTICES: Record<string, string> = {
  'mfa-expired': 'Doğrulama süresi doldu. Yeniden giriş yapın.',
  'mfa-reset':
    'Doğrulama uygulamanız kaldırıldı ve tüm oturumlarınız kapatıldı. Yenisini kurmak için giriş yapın.',
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const { error, reason } = await searchParams;
  // An operator who was working a moment ago and is suddenly back here deserves
  // to know why. Without it, an idle timeout is indistinguishable from the
  // panel breaking.
  const sessionEnded = reason === 'session-expired';
  // The seeded local account's address is a convenience for a developer's
  // machine, shown (and prefilled) on APP_ENVIRONMENT=local only. Its password
  // is never shown anywhere: there is no default one — the seed takes it from
  // SEED_SUPER_ADMIN_PASSWORD (STG-003).
  const showLocalHint = isLocalEnvironment();

  return (
    <main className="auth-page">
      {/*
        A plain HTML post to a fixed URL rather than a Server Action: a sign-in
        form left open across a deploy has to keep working. See login/submit.
        SEC-AUTH-ABUSE-001: the same Turnstile check the web's sign-in carries,
        judged by the API under the same rules. Cloudflare Access in front of
        this host stays where it is; this is a second layer, not its stand-in.
      */}
      <TurnstileForm
        className="auth-card"
        turnstile={readTurnstileWebConfig()}
        turnstileAction={TURNSTILE_ACTIONS.login}
        action="/login/submit"
        testId="admin-login-form"
      >
        <div className="auth-brand">
          <BrandMark size="lg" />
          <div className="auth-brand-text">
            <h1 className="auth-title">TakTick Yönetim</h1>
            <p className="auth-subtitle">Yönetim paneline giriş yapın</p>
          </div>
        </div>
        {error ? (
          <div className="error-message" role="alert" data-testid="login-error">
            {isCredentialRefusal(error)
              ? CREDENTIAL_REFUSAL_MESSAGES[error]
              : error === 'inactive'
                ? 'Bu yönetici hesabı kapalı. Yeniden açılması için bir süper yöneticiye başvurun.'
                : 'Giriş başarısız. E-posta ve şifrenizi kontrol edin.'}
          </div>
        ) : null}
        {reason && MFA_NOTICES[reason] && !error ? (
          <div className="admin-session-notice" role="status" data-testid="mfa-notice">
            {MFA_NOTICES[reason]}
          </div>
        ) : null}
        {sessionEnded && !error ? (
          <div className="admin-session-notice" role="status" data-testid="session-expired-notice">
            Güvenliğiniz için, bir süre işlem yapılmadığından oturumunuz sonlandırıldı. Devam etmek
            için tekrar giriş yapın.
          </div>
        ) : null}
        <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
          <label className="form-row">
            <span>E-posta</span>
            <input name="email" type="email" defaultValue={showLocalHint ? 'admin@taktic.local' : undefined} required autoComplete="email" />
          </label>
          <label className="form-row">
            <span>Şifre</span>
            <input name="password" type="password" required autoComplete="current-password" />
          </label>
          {/*
            Changes how long the session may live and whether its cookie
            survives closing the browser — nothing more. Nothing is written to
            the browser's own storage: no password, no token, no identity. An
            idle half hour still ends the session either way.
          */}
          <label className="admin-remember" htmlFor="rememberMe">
            <input id="rememberMe" type="checkbox" name="rememberMe" value="true" />
            <span>Beni hatırla</span>
          </label>
          <TurnstileSubmit className="btn btn-primary btn-block">Giriş Yap</TurnstileSubmit>
        </div>
        {/* ADMIN-AUTH-001: the panel's own reset flow; see app/sifre-unuttum. */}
        <p className="auth-footnote">
          <Link href="/sifre-unuttum" style={{ textDecoration: 'underline' }}>
            Şifremi Unuttum
          </Link>
        </p>
        {showLocalHint ? (
          <p className="auth-footnote" data-testid="local-admin-hint">
            Yerel admin: <code>admin@taktic.local</code> — şifre, seed çalıştırılırken verilen{' '}
            <code>SEED_SUPER_ADMIN_PASSWORD</code>.
          </p>
        ) : null}
      </TurnstileForm>
    </main>
  );
}

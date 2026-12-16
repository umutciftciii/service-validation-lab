import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import qrcode from 'qrcode-generator';
import { BrandMark } from '../../../components/brand-mark';
import { groupSecret, mfaErrorMessage } from '../../../lib/mfa';

const apiUrl = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

// The set-up page holds the account's secret: never from a cache.
export const dynamic = 'force-dynamic';

type PendingStep =
  | { step: 'VERIFY' }
  | { step: 'MAIL'; email: string }
  | { step: 'ENROL'; secret: string; otpauthUrl: string; recoveryCodes: string[] };

async function readStep(): Promise<PendingStep> {
  const cookie = (await cookies()).toString();
  const call = (path: string) =>
    fetch(`${apiUrl}${path}`, { cache: 'no-store', headers: { accept: 'application/json', cookie } });
  const response = await call('/auth/mfa');
  if (response.ok) {
    return (await response.json()) as PendingStep;
  }
  // Already through (the back button), or no longer waiting.
  redirect((await call('/auth/me')).ok ? '/' : '/login?reason=mfa-expired');
}

/**
 * ADMIN-MFA-001: what a staff password opens — the panel itself only after a
 * code from the authenticator app. An account without one sets it up here; the
 * API makes nothing else reachable until then.
 */
export default async function SecondStepPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const error = mfaErrorMessage((await searchParams).error);
  const pending = await readStep();

  return (
    <main className="auth-page">
      <div className="auth-card" data-testid="mfa-card">
        <div className="auth-brand">
          <BrandMark size="lg" />
          <div className="auth-brand-text">
            <h1 className="auth-title">
              {HEADINGS[pending.step]}
            </h1>
            <p className="auth-subtitle">TakTick Yönetim</p>
          </div>
        </div>
        {error ? (
          <div className="error-message" role="alert" data-testid="mfa-error">
            {error}
          </div>
        ) : null}
        {pending.step === 'ENROL' ? <Enrol pending={pending} /> : null}
        {pending.step === 'MAIL' ? <MailCode email={pending.email} /> : null}
        {pending.step === 'VERIFY' ? <Verify /> : null}
        <p className="auth-footnote">
          <Link href="/login" style={{ textDecoration: 'underline' }}>
            Giriş ekranına dön
          </Link>
        </p>
      </div>
    </main>
  );
}

const HEADINGS = {
  MAIL: 'E-postanızı doğrulayın',
  ENROL: 'Doğrulama uygulamasını kurun',
  VERIFY: 'Doğrulama kodu',
} as const;

/** Before the authenticator is shown: the password alone must not set one up. */
function MailCode({ email }: { email: string }) {
  return (
    <form action="/login/dogrulama/submit" method="post" className="mfa-steps" data-testid="mfa-mail-form">
      <input type="hidden" name="step" value="mail" />
      <p className="auth-meta">
        Doğrulama uygulamanızı kurmadan önce hesabın size ait olduğunu doğruluyoruz. <strong>{email}</strong>{' '}
        adresine gönderdiğimiz 8 haneli kodu girin.
      </p>
      <label className="form-row">
        <span>E-postadaki kod</span>
        <input
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9 ]{8,9}"
          maxLength={9}
          title="E-postadaki 8 haneli kod"
          required
          autoFocus
        />
      </label>
      <button className="btn btn-primary btn-block" type="submit">
        Devam Et
      </button>
      <p className="auth-meta-note">
        Kod 30 dakika geçerlidir. Gelmediyse istenmeyen klasörüne bakın ya da giriş ekranına dönüp yeniden giriş
        yapın; her girişte yeni kod gönderilir.
      </p>
    </form>
  );
}

function Enrol({ pending }: { pending: Extract<PendingStep, { step: 'ENROL' }> }) {
  return (
    <form action="/login/dogrulama/submit" method="post" className="mfa-steps" data-testid="mfa-enrol-form">
      <input type="hidden" name="step" value="enrol" />
      <p className="auth-meta">
        Yönetici hesapları, şifreye ek olarak telefondaki bir doğrulama uygulamasıyla korunur. Google
        Authenticator, Microsoft Authenticator, 1Password ya da benzeri bir uygulama kullanabilirsiniz.
      </p>

      <section>
        <h2 className="mfa-heading">1. Kodu uygulamayla tarayın</h2>
        <QrCode text={pending.otpauthUrl} />
        <details className="auth-meta-note">
          <summary>Tarayamıyorsanız anahtarı elle girin</summary>
          <code className="mfa-secret" data-testid="mfa-secret">
            {groupSecret(pending.secret)}
          </code>
        </details>
      </section>

      <section>
        <h2 className="mfa-heading">2. Kurtarma kodlarını saklayın</h2>
        <p className="auth-meta-note">
          Telefonunuz yanınızda olmadığında her biri bir kez giriş yaptırır. Yalnız bu ekranda görünürler; parola
          yöneticinize ya da güvenli bir yere kaydedin.
        </p>
        <ul className="mfa-codes" data-testid="mfa-recovery-codes">
          {pending.recoveryCodes.map((code) => (
            <li key={code}>
              <code>{code}</code>
            </li>
          ))}
        </ul>
        <label className="admin-remember" htmlFor="saved">
          <input id="saved" type="checkbox" name="saved" required />
          <span>Kurtarma kodlarını kaydettim</span>
        </label>
      </section>

      <section>
        <h2 className="mfa-heading">3. Uygulamadaki kodu girin</h2>
        <CodeField />
      </section>

      <button className="btn btn-primary btn-block" type="submit">
        Kurulumu Tamamla
      </button>
    </form>
  );
}

function Verify() {
  return (
    <>
      <form action="/login/dogrulama/submit" method="post" className="mfa-steps" data-testid="mfa-verify-form">
        <input type="hidden" name="step" value="verify" />
        <p className="auth-meta">Doğrulama uygulamanızda TakTick Yönetim için görünen kodu girin.</p>
        <CodeField autoFocus />
        <button className="btn btn-primary btn-block" type="submit">
          Doğrula
        </button>
      </form>
      <details className="mfa-recovery" data-testid="mfa-recovery">
        <summary>Telefonum yanımda değil</summary>
        <form action="/login/dogrulama/submit" method="post" className="mfa-steps">
          <input type="hidden" name="step" value="verify" />
          <label className="form-row">
            <span>Kurtarma kodu</span>
            <input
              name="code"
              required
              maxLength={40}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX"
            />
          </label>
          <button className="btn btn-block" type="submit">
            Kurtarma Koduyla Gir
          </button>
          <p className="auth-meta-note">
            Kodlarınız da yoksa bir süper yönetici, hesabınızın doğrulama uygulamasını sıfırlayabilir.
          </p>
        </form>
      </details>
    </>
  );
}

function CodeField({ autoFocus }: { autoFocus?: boolean }) {
  return (
    <label className="form-row">
      <span>6 haneli kod</span>
      <input
        name="code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]{6,7}"
        maxLength={7}
        title="Uygulamadaki 6 haneli kod"
        required
        autoFocus={autoFocus}
      />
    </label>
  );
}

/** Drawn on this server: the code contains the secret and goes to no service. */
function QrCode({ text }: { text: string }) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (qr.isDark(row, col)) path += `M${col} ${row}h1v1h-1z`;
    }
  }
  return (
    <svg
      className="mfa-qr"
      viewBox={`-4 -4 ${size + 8} ${size + 8}`}
      role="img"
      aria-label="Doğrulama uygulamasıyla taranacak kare kod"
      shapeRendering="crispEdges"
      data-testid="mfa-qr"
    >
      <rect x={-4} y={-4} width={size + 8} height={size + 8} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

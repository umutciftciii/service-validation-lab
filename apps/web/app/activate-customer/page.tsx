import { formatDateTime, safeRedirectPathOrNull } from '@taktic/shared';
import Link from 'next/link';
import { PASSWORD_MIN_LENGTH } from '../../lib/password-policy';
import { PasswordFields } from '../password-criteria';
import { ActivationLinkRefusal, ActivationLinkUnchecked } from './link-refusal';
import { privatePageMetadata } from '../../lib/seo-metadata';

export const metadata = privatePageMetadata('Hesabı etkinleştir');

const apiUrl =
  process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

type SearchParams = {
  token?: string;
  success?: string;
  error?: string;
  redirectTo?: string;
};

type ActivateCustomerPageProps = {
  searchParams: Promise<SearchParams>;
};

type ValidateSuccess = {
  valid: true;
  customer: {
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
  };
  expiresAt: string;
};

type ValidateResult =
  | { kind: 'ok'; payload: ValidateSuccess }
  /** The API's answer about the link: its code, or null when it gave none. */
  | { kind: 'refused'; code: string | null }
  /** No answer about the link at all. */
  | { kind: 'unchecked' };

async function validateActivationToken(token: string): Promise<ValidateResult> {
  try {
    const response = await fetch(
      `${apiUrl}/auth/customer-activation?token=${encodeURIComponent(token)}`,
      {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      },
    );

    // Only a 400 is an answer about the link. Anything else (a rate limit, an
    // outage) says nothing about it, and must not read as "invalid".
    if (response.status === 400) {
      return { kind: 'refused', code: await readRefusalCode(response) };
    }
    if (!response.ok) {
      return { kind: 'unchecked' };
    }

    const payload = (await response.json()) as ValidateSuccess;
    return { kind: 'ok', payload };
  } catch {
    return { kind: 'unchecked' };
  }
}

async function readRefusalCode(response: Response): Promise<string | null> {
  try {
    const { code } = (await response.json()) as { code?: unknown };
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/**
 * The product's own zone, never the process's. A server running in UTC must not
 * tell an Istanbul visitor their link expires three hours earlier than it does.
 */
const formatExpiry = formatDateTime;

export default async function ActivateCustomerPage({ searchParams }: ActivateCustomerPageProps) {
  const { token, success, error, redirectTo } = await searchParams;

  if (success === '1') {
    return (
      <main id="icerik" className="auth-screen">
        <div className="auth-screen-card auth-screen-card-compact">
          <img className="auth-brand-logo" src="/brand/logo.png" alt="TakTick" />
          <h1 className="auth-screen-title">Şifreniz oluşturuldu</h1>
          <p className="auth-screen-subtitle">
            Artık e-posta ve şifrenizle giriş yapabilirsiniz.
          </p>
          <Link className="auth-screen-submit" href="/login" style={{ textAlign: 'center' }}>
            Giriş Yap
          </Link>
        </div>
      </main>
    );
  }

  if (!token || !token.trim()) {
    return <ActivationLinkRefusal code={null} />;
  }

  const result = await validateActivationToken(token);

  if (result.kind === 'refused') {
    return <ActivationLinkRefusal code={result.code} />;
  }

  if (result.kind === 'unchecked') {
    const safeRedirectTo = safeRedirectPathOrNull(redirectTo ?? '');
    const retry = new URLSearchParams({ token, ...(safeRedirectTo ? { redirectTo: safeRedirectTo } : {}) });
    return <ActivationLinkUnchecked retryHref={`/activate-customer?${retry.toString()}`} />;
  }

  const { customer, expiresAt } = result.payload;
  const displayName = customer.name ?? customer.email ?? customer.phone ?? 'Müşteri';

  const fieldError =
    error === 'password'
      ? `Şifre en az ${PASSWORD_MIN_LENGTH} karakter olmalıdır.`
      : error === 'mismatch'
        ? 'Şifreler eşleşmiyor.'
        : error === 'submit'
          ? 'Şifre belirlenemedi. Lütfen tekrar deneyin.'
          : null;

  return (
    <main id="icerik" className="auth-screen">
      <form
        className="auth-screen-card auth-screen-card-compact"
        action="/activate-customer/submit"
        method="post"
      >
        <img className="auth-brand-logo" src="/brand/logo.png" alt="TakTick" />
        <h1 className="auth-screen-title">Şifre belirleyin</h1>
        <p className="auth-screen-subtitle">
          Merhaba {displayName}, TakTick hesabınızı kullanmaya başlamak için bir şifre belirleyin.
        </p>

        <div className="auth-screen-fields">
          <div style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--color-neutral-800)' }}>
            {customer.email ? <div>E-posta: {customer.email}</div> : null}
            {customer.phone ? <div>Telefon: {customer.phone}</div> : null}
            <div style={{ marginTop: 4, fontSize: 12, color: 'var(--color-neutral-700)' }}>
              Bağlantı son geçerlilik: {formatExpiry(expiresAt)}
            </div>
          </div>
        </div>

        {fieldError ? (
          <div className="auth-screen-error" role="alert">
            {fieldError}
          </div>
        ) : null}

        <input type="hidden" name="token" value={token} />
        <input
          type="hidden"
          name="redirectTo"
          value={safeRedirectPathOrNull(redirectTo ?? '') ?? ''}
        />

        <div className="auth-screen-fields">
          <PasswordFields />
        </div>

        <button className="auth-screen-submit" type="submit">
          Şifreyi Kaydet
        </button>

        <p className="auth-screen-support" style={{ marginTop: 16 }}>
          Zaten şifreniz var mı?{' '}
          <Link href="/login" style={{ textDecoration: 'underline' }}>
            Giriş yapın
          </Link>
          .
        </p>
      </form>
    </main>
  );
}

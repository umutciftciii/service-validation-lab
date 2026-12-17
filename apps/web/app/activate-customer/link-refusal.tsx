import Link from 'next/link';
import { ACTIVATION_RESEND_PATH } from '../login/activation-hint';

type Action = { href: string; label: string };
type Refusal = { title: string; body: string; primary: Action; secondary: Action };

const ASK_AGAIN: Action = { href: ACTIVATION_RESEND_PATH, label: 'Yeni bağlantı iste' };
const SIGN_IN: Action = { href: '/login', label: 'Giriş yap' };

const INVALID: Refusal = {
  title: 'Bağlantı geçersiz',
  body: 'Bu etkinleştirme bağlantısı geçerli değil. Bağlantının tamamını açtığınızdan emin olun ya da yeni bir bağlantı isteyin.',
  primary: ASK_AGAIN,
  secondary: SIGN_IN,
};

const ALREADY_ACTIVE: Refusal = {
  title: 'Hesabınız zaten etkin',
  body: 'Bu hesabın şifresi belirlenmiş. E-posta adresiniz ve şifrenizle giriş yapabilirsiniz.',
  primary: SIGN_IN,
  secondary: { href: '/sifre-unuttum', label: 'Şifremi unuttum' },
};

/**
 * What each refusal of an activation link means for the person holding it, and
 * the way on from there (TT-ACT-001). Keyed by the API's code, never by its
 * sentence, and an unknown code reads as an invalid link.
 *
 * None of them names an account, an address or a number. The link's own state
 * is told only to somebody who holds the real token.
 */
const REFUSALS: Record<string, Refusal> = {
  ACTIVATION_LINK_USED: {
    ...ALREADY_ACTIVE,
    title: 'Bağlantı zaten kullanılmış',
    body: 'Bu bağlantıyla şifre belirlenmiş. E-posta adresiniz ve şifrenizle giriş yapabilirsiniz.',
  },
  ACTIVATION_ACCOUNT_ALREADY_ACTIVE: ALREADY_ACTIVE,
  ACTIVATION_LINK_SUPERSEDED: {
    title: 'Bu bağlantının yerine yenisi oluşturuldu',
    body: 'Güvenliğiniz için yalnızca en son oluşturulan bağlantı çalışır. Size ulaşan en son bağlantıyı açın; bulamazsanız yeni bir bağlantı isteyin.',
    primary: ASK_AGAIN,
    secondary: SIGN_IN,
  },
  ACTIVATION_LINK_EXPIRED: {
    title: 'Bağlantının süresi dolmuş',
    body: 'Etkinleştirme bağlantıları 72 saat geçerlidir. Şifrenizi belirlemek için yeni bir bağlantı isteyin.',
    primary: ASK_AGAIN,
    secondary: SIGN_IN,
  },
};

export function ActivationLinkRefusal({ code }: { code: string | null }) {
  const { title, body, primary, secondary } = (code && Object.hasOwn(REFUSALS, code) && REFUSALS[code]) || INVALID;
  return (
    <main id="icerik" className="auth-screen">
      <div className="auth-screen-card auth-screen-card-compact" data-testid="activation-link-refusal">
        <img className="auth-brand-logo" src="/brand/logo.png" alt="TakTick" />
        <h1 className="auth-screen-title">{title}</h1>
        <p className="auth-screen-subtitle">{body}</p>
        <Link className="auth-screen-submit" href={primary.href} style={{ textAlign: 'center' }}>
          {primary.label}
        </Link>
        <p className="auth-screen-support" style={{ marginTop: 16 }}>
          <Link href={secondary.href} style={{ textDecoration: 'underline' }}>
            {secondary.label}
          </Link>
        </p>
      </div>
    </main>
  );
}

/** The API could not be asked: nothing is known about the link, so nothing is said about it. */
export function ActivationLinkUnchecked({ retryHref }: { retryHref: string }) {
  return (
    <main id="icerik" className="auth-screen">
      <div className="auth-screen-card auth-screen-card-compact" data-testid="activation-link-unchecked">
        <img className="auth-brand-logo" src="/brand/logo.png" alt="TakTick" />
        <h1 className="auth-screen-title">Bağlantı şu anda kontrol edilemiyor</h1>
        <p className="auth-screen-subtitle">Bağlantınız geçerliliğini korur. Birazdan tekrar deneyin.</p>
        <a className="auth-screen-submit" href={retryHref} style={{ textAlign: 'center' }}>
          Tekrar dene
        </a>
      </div>
    </main>
  );
}

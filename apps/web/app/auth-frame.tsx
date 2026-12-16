import Link from 'next/link';
import type { ReactNode } from 'react';

const POSTER_POINTS = [
  'Taleplerinin durumunu tek ekrandan izle',
  'Gelen teklifleri yan yana karşılaştır',
  'Kabul ettiğin ustayla iletişime geç',
];

type AuthFrameProps = {
  /** Which of the two tabs is the current screen. */
  tab: 'login' | 'register';
  /** Where the register tab should go — customer and provider sign-up differ. */
  registerHref?: string;
  loginHref?: string;
  /**
   * Whether to draw the sign-in / sign-up tabs. A screen a signed-in person can
   * land on (the result of a verification link) passes false for them: offering
   * "Giriş yap" and "Hesap oluştur" to somebody already signed in is wrong
   * (STAGING-UAT-001 D0/G2).
   */
  showTabs?: boolean;
  children: ReactNode;
};

/**
 * The shared sign-in / sign-up frame: an accent poster on the left, the form on
 * the right under a two-tab switch.
 *
 * The form comes first in the document and the poster second (MOBILE-UX-
 * HARDENING-001). On a phone the two stack, and the stack follows the source:
 * the sign-in, the result of a verification link, the reset — whatever the
 * person came to do — is the first thing under the header, and the poster is a
 * short coda after it. It used to be the other way round, and a 380px red block
 * pushed the form below the first screen on every phone. A screen reader reads
 * the same order, which is also the right one: the page's <h1> is in the form,
 * and the poster's <h2> no longer precedes it.
 *
 * The desktop picture is unchanged — poster left, form right — and is drawn by
 * grid placement from 900px up, not by reordering the markup.
 *
 * The tabs are links, not client state, because the two sides are separate
 * routes with their own server actions — swapping them in place would break the
 * redirect contract each action relies on.
 */
export function AuthFrame({
  tab,
  registerHref = '/register/customer',
  loginHref = '/login',
  showTabs = true,
  children,
}: AuthFrameProps) {
  return (
    <main className="auth-screen auth-screen-split">
      <section className="auth-form-side">
        <div className="auth-screen-card">
          {showTabs ? (
            <div className="auth-tabs" role="tablist" aria-label="Hesap">
              <Link
                className={`auth-tab${tab === 'login' ? ' is-active' : ''}`}
                href={loginHref}
                role="tab"
                aria-selected={tab === 'login'}
              >
                Giriş yap
              </Link>
              <Link
                className={`auth-tab${tab === 'register' ? ' is-active' : ''}`}
                href={registerHref}
                role="tab"
                aria-selected={tab === 'register'}
              >
                Hesap oluştur
              </Link>
            </div>
          ) : null}

          {children}
        </div>
      </section>

      <aside className="auth-poster" aria-label="TakTick hesabı">
        <span className="kicker">
          <span className="brand-word">TakTick</span> hesabı
        </span>
        <h2 className="auth-poster-title">Talepler, teklifler ve eşleşmeler tek yerde.</h2>
        <p className="auth-poster-sub">
          Bir hesapla talep aç, gelen teklifleri karşılaştır, kabul ettiğin ustayla iletişime geç.
        </p>
        <ul className="auth-poster-list">
          {POSTER_POINTS.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
      </aside>
    </main>
  );
}

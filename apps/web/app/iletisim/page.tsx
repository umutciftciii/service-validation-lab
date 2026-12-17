import type { Metadata } from 'next';
import Link from 'next/link';
import { getCurrentUserForDisplay } from '../../lib/api';
import { readTurnstileWebConfig } from '../../lib/turnstile';
import { ContactForm } from './contact-form';

export const metadata: Metadata = {
  title: 'İletişim · TakTick',
  description: 'Hesabınıza girmeden TakTick ekibine yazın.',
  robots: { index: false, follow: true },
};

/**
 * U-09: the way to reach the desk without an account.
 *
 * Somebody signed in is pointed at their own support tickets first, because a
 * ticket carries its whole conversation; the form stays for everybody.
 */
export default async function ContactPage() {
  const user = await getCurrentUserForDisplay();
  const hasDesk = user?.role === 'CUSTOMER' || user?.role === 'PROVIDER';

  return (
    <main id="icerik" className="lp-container help-page">
      <p className="kicker">İletişim</p>
      <h1>Bize yazın</h1>
      <p className="help-lead">
        Giriş yapmadan yazabilirsiniz. Sık sorulan konular için{' '}
        <Link href="/yardim">yardım sayfalarına</Link> da bakabilirsiniz.
      </p>

      {hasDesk ? (
        <p className="notice" data-testid="contact-signed-in-hint">
          <span>
            Hesabınız açık. <Link href="/destek/yeni">Destek talebi</Link> açarsanız yanıtı ve yazışmayı
            panelinizde görürsünüz.
          </span>
        </p>
      ) : null}

      <ContactForm turnstile={readTurnstileWebConfig()} />
    </main>
  );
}

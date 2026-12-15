import Link from 'next/link';
import { ACTIVATION_RESEND_PATH } from '../../login/activation-hint';

/**
 * The activation step on the guest receipt (TT-ACT-001).
 *
 * A guest request opens a TakTick account in the same breath, and that account
 * has no password until its activation link is used. The receipt therefore
 * says so as a next step, not as a footnote: what was opened, what to do, and
 * — if the mail does not arrive — where to ask for another one. It used to
 * send them to the registration form instead, which answers "already
 * registered" and was the dead end of the 2026-12-04 staging incident.
 *
 * Rendered as prose (`notice-prose`) so the links sit inside the sentences.
 * The visitor has no session, so nothing about the request itself is said.
 */
export function GuestActivationNote() {
  return (
    <div
      className="notice notice-prose"
      role="status"
      data-testid="request-success-activation-note"
      style={{ marginTop: 14 }}
    >
      <strong data-testid="request-success-activation-title">Sonraki adım: hesabınızı etkinleştirin</strong>
      <p style={{ margin: '6px 0 0' }}>
        Talebinizle birlikte bu iletişim bilgilerine bağlı bir TakTick hesabı açıldı. Talebinizi
        takip edebilmeniz için e-posta adresinize bir etkinleştirme bağlantısı gönderdik; bağlantıyla
        şifrenizi belirleyin.
      </p>
      <p style={{ margin: '6px 0 0' }}>
        E-posta birkaç dakika içinde ulaşmazsa gereksiz (spam) klasörünü kontrol edin ya da{' '}
        <Link href={ACTIVATION_RESEND_PATH} data-testid="request-success-activation-resend">
          etkinleştirme bağlantısını yeniden isteyin
        </Link>
        . Yeni bir hesap açmanıza gerek yok.
      </p>
    </div>
  );
}

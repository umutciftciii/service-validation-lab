import Link from 'next/link';
import { AuthFrame } from '../../auth-frame';
import { TurnstileForm, TurnstileSubmit } from '../../request-fields/turnstile-form';
import { TURNSTILE_ACTIONS, readTurnstileWebConfig } from '../../../lib/turnstile';
import { RoleSwitch } from '../role-switch';
import { ACTIVATION_RESEND_PATH } from '../../login/activation-hint';
import { registerErrorMessage } from '../error-message';
import { RegisterDuplicateActions } from '../duplicate-actions';
import { PasswordFields } from '../../password-criteria';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Müşteri hesabı oluştur');

type CustomerRegisterPageProps = {
  searchParams: Promise<{ error?: string; notice?: string }>;
};

export default async function CustomerRegisterPage({ searchParams }: CustomerRegisterPageProps) {
  const { error, notice } = await searchParams;

  return (
    <AuthFrame tab="register" registerHref="/register/customer">
      <TurnstileForm
        turnstile={readTurnstileWebConfig()}
        turnstileAction={TURNSTILE_ACTIONS.register}
        action="/register/customer/submit"
        style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
        testId="register-customer-form"
      >
        <h1 className="auth-screen-title">Hesap oluştur</h1>
        <p className="auth-screen-subtitle">
          Taleplerinizi takip etmek ve teklifleri tek yerde görmek için hesap açın.
        </p>

        <RoleSwitch active="customer" />

        {notice === 'activation-sent' ? (
          <div className="auth-screen-notice notice-prose" role="status" data-testid="register-activation-sent">
            Bu iletişim bilgileriyle daha önce talep oluşturulduğu için adınıza bir TakTick hesabı
            açılmış; yeni bir hesap açmanız gerekmiyor. Hesabınıza kayıtlı e-posta adresine
            ulaşan en son etkinleştirme bağlantısıyla şifrenizi belirledikten sonra taleplerinize ve
            tekliflerinize erişebilirsiniz. Bağlantıyı bulamazsanız gereksiz (spam) klasörünü kontrol
            edin ya da{' '}
            <Link href={ACTIVATION_RESEND_PATH} style={{ textDecoration: 'underline' }}>
              yeniden isteyin
            </Link>
            . Az önce bir bağlantı istendiyse yenisi gönderilmeyebilir; son bağlantınız geçerliliğini korur.
          </div>
        ) : null}

        {error ? (
          <div className="auth-screen-error" role="alert">
            {registerErrorMessage(error)}
            {error === 'duplicate' ? <RegisterDuplicateActions /> : null}
          </div>
        ) : null}

        <div className="auth-screen-fields">
          <label className="auth-screen-field">
            <span className="auth-screen-label">Ad soyad *</span>
            <input
              className="auth-screen-input"
              name="name"
              required
              autoComplete="name"
            />
          </label>
          <label className="auth-screen-field">
            <span className="auth-screen-label">E-posta *</span>
            <input
              className="auth-screen-input"
              name="email"
              type="email"
              required
              autoComplete="email"
            />
          </label>
          <label className="auth-screen-field">
            <span className="auth-screen-label">Telefon</span>
            <input
              className="auth-screen-input"
              name="phone"
              autoComplete="tel"
              placeholder="05XX XXX XX XX"
            />
          </label>
          {/*
            One field, so no matching criterion — the register endpoint asks for
            a password once. The length rule shown is the API's own.
          */}
          <PasswordFields withConfirm={false} labels={{ password: 'Şifre *' }} />
        </div>

        <TurnstileSubmit className="auth-screen-submit">Hesap Oluştur</TurnstileSubmit>

        <p className="auth-screen-bottom-link">
          Zaten hesabınız var mı?
          <Link href="/login">Giriş yapın</Link>
        </p>
      </TurnstileForm>
    </AuthFrame>
  );
}

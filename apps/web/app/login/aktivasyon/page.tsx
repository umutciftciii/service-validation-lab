import Link from 'next/link';
import { AuthFrame } from '../../auth-frame';
import { TurnstileForm, TurnstileSubmit } from '../../request-fields/turnstile-form';
import {
  CREDENTIAL_REFUSAL_MESSAGES,
  TURNSTILE_ACTIONS,
  isCredentialRefusal,
  readTurnstileWebConfig,
} from '../../../lib/turnstile';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Etkinleştirme bağlantısı iste');

type ActivationResendPageProps = {
  searchParams: Promise<{ sent?: string; error?: string }>;
};

/**
 * TT-ACT-001: the way back into an account the platform opened for a guest
 * request and that was never activated. Built like "şifremi unuttum": one
 * address in, one answer out, the same for every address.
 */
export default async function ActivationResendPage({ searchParams }: ActivationResendPageProps) {
  const { sent, error } = await searchParams;

  if (sent === '1') {
    return (
      <AuthFrame tab="login">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="activation-resend-sent">
          <h1 className="auth-screen-title">İsteğiniz alındı</h1>
          {/*
            Worded so it is true either way. The API never says whether an
            address is waiting for activation, and neither may this screen.
          */}
          <p className="auth-screen-subtitle">
            Girdiğiniz adres etkinleştirilmemiş bir TakTick hesabına aitse, şifrenizi o adrese ulaşan en son
            etkinleştirme bağlantısıyla belirleyebilirsiniz.
          </p>
          <p className="auth-screen-support" style={{ marginTop: 0 }}>
            Az önce ya da gün içinde birkaç kez bağlantı istendiyse yenisi gönderilmeyebilir; elinizdeki son
            bağlantı geçerliliğini korur. Bağlantı bulamazsanız gereksiz (spam) klasörünü kontrol edin ve birkaç
            dakika sonra{' '}
            <Link href="/login/aktivasyon" style={{ textDecoration: 'underline' }}>
              yeniden isteyin
            </Link>
            .
          </p>
          <Link className="auth-screen-submit" href="/login" style={{ textAlign: 'center' }}>
            Giriş ekranına dön
          </Link>
        </div>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame tab="login">
      <TurnstileForm
        turnstile={readTurnstileWebConfig()}
        turnstileAction={TURNSTILE_ACTIONS.activationResend}
        action="/login/aktivasyon/submit"
        style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
        testId="activation-resend-form"
      >
        <h1 className="auth-screen-title">Hesabınızı etkinleştirin</h1>
        <p className="auth-screen-subtitle">
          Talep oluştururken hesabınız otomatik açıldıysa, şifrenizi etkinleştirme bağlantısıyla
          belirlersiniz. Talepte kullandığınız e-posta adresini girin; bağlantıyı yeniden gönderelim.
        </p>

        {/*
          Only the security check and the throttle can fail visibly here, and
          neither depends on the address typed.
        */}
        {isCredentialRefusal(error) ? (
          <div className="auth-screen-error" role="alert" data-testid="activation-resend-error">
            {CREDENTIAL_REFUSAL_MESSAGES[error]}
          </div>
        ) : null}

        <div className="auth-screen-fields">
          <label className="auth-screen-field">
            <span className="auth-screen-label">E-posta</span>
            <input
              className="auth-screen-input"
              name="email"
              type="email"
              required
              autoComplete="email"
              placeholder="ornek@eposta.com"
            />
          </label>
        </div>

        <TurnstileSubmit className="auth-screen-submit">Bağlantıyı Gönder</TurnstileSubmit>

        <p className="auth-screen-support">
          Hesabınızın şifresi var mı?{' '}
          <Link href="/login" style={{ textDecoration: 'underline' }}>
            Giriş yapın
          </Link>{' '}
          ya da{' '}
          <Link href="/sifre-unuttum" style={{ textDecoration: 'underline' }}>
            şifrenizi sıfırlayın
          </Link>
          .
        </p>
      </TurnstileForm>
    </AuthFrame>
  );
}

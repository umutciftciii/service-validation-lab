import { KeyValueList } from '../../components/key-value-list';
import { PageHeader } from '../../components/page-header';
import { SectionCard } from '../../components/section-card';
import { apiFetch, formatDateTime, requireAdmin, type StaffAuthenticatorSummary } from '../../lib/api';
import { mfaErrorMessage } from '../../lib/mfa';

/**
 * ADMIN-MFA-001: every staff member's own second factor. No permission gates
 * it — it is about the account that is signed in and no other.
 */
export default async function AccountSecurityPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  await requireAdmin();
  const error = mfaErrorMessage((await searchParams).error);
  const authenticator = await apiFetch<StaffAuthenticatorSummary>('/auth/mfa/authenticator');
  const fewCodes = authenticator.recoveryCodesLeft <= 3;

  return (
    <main className="system-page">
      <PageHeader title="Hesap güvenliği" subtitle="Girişte kullandığınız doğrulama uygulaması" />
      {error ? (
        <div className="notice notice-error detail-notice" role="alert" data-testid="mfa-error">
          {error}
        </div>
      ) : null}
      <SectionCard title="Doğrulama uygulaması" testId="own-authenticator">
        <KeyValueList
          items={[
            {
              label: 'Kurulum',
              value: authenticator.enrolledAt ? formatDateTime(authenticator.enrolledAt) : null,
            },
            {
              label: 'Kalan kurtarma kodu',
              value: (
                <span className={fewCodes ? 'badge badge-warn' : 'badge badge-good'} data-testid="recovery-codes-left">
                  {authenticator.recoveryCodesLeft}
                </span>
              ),
            },
          ]}
        />
        <p className="detail-muted-note">
          Telefonunuzu değiştirdiyseniz ya da yeni kurtarma kodlarına ihtiyacınız varsa uygulamayı yeniden kurun. Bütün
          oturumlarınız kapanır; şifrenizle giriş yapıp yeni kare kodu tararsınız.
        </p>
        <form action="/hesap-guvenligi/submit" method="post" className="mfa-reset" data-testid="own-authenticator-reset">
          <label className="form-row">
            <span>Uygulamadaki kod ya da bir kurtarma kodu</span>
            <input name="code" required maxLength={40} autoComplete="one-time-code" spellCheck={false} />
          </label>
          <button className="btn" type="submit">
            Yeniden kur
          </button>
        </form>
      </SectionCard>
    </main>
  );
}

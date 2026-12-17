import { serviceAreaLabel } from '@taktic/shared';
import { notFound, redirect } from 'next/navigation';
import Link from 'next/link';
import {
  apiFetch,
  fetchOrNotFound,
  getCurrentUser,
  ProviderOffer,
  ProviderProfile,
  type ReviewSummary,
  statusLabel,
} from '../../../lib/api';
import { describeBusinessRegistration } from '../../../lib/business-registration';
import { readTurnstileWebConfig } from '../../../lib/turnstile';
import { ReviewSummaryCard } from '../../review-summary-card';
import { ProviderShell } from '../provider-shell';
import { ProviderStatusNotice } from '../provider-status-notice';
import { readCreditBalance, readListOrNull } from '../provider-data';
import { providerStatusBadgeClass } from '../provider-ui';
import { AccountContactCard } from './account-contact-card';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('İşletme profili');

type ProviderPreviewPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ProviderPreviewPage({ params, searchParams }: ProviderPreviewPageProps) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?redirectTo=/providers/${id}`);
  }

  const provider = await fetchOrNotFound(() => apiFetch<ProviderProfile>(`/providers/${id}`));

  // This screen is the provider's own profile inside their panel, so it needs
  // the private projection. Anyone else gets the public business card back and
  // has no business on this route.
  if (provider.visibility === 'public') {
    notFound();
  }

  const [offers, creditBalance, reviewSummary] = await Promise.all([
    // A failure reads as "—" in the rail, never as zero offers (H-11).
    readListOrNull<ProviderOffer>(`/providers/${id}/offers`),
    readCreditBalance(id),
    safeReviewSummary(id),
  ]);

  /*
   * The rail's figures are counted from this provider's own offers, and the
   * rating from the reviews customers left on the jobs those offers won —
   * every live review, no public threshold, because this is the business's
   * own screen (see `reviewSummary` on the dashboard route). Anything the
   * platform does not record — an average response time — is not shown at
   * all rather than filled in.
   */
  const totalOffers = offers?.length ?? null;
  const wonOffers = offers?.filter((offer) => offer.status === 'ACCEPTED').length ?? null;
  const winRate = totalOffers && wonOffers !== null ? Math.round((wonOffers / totalOffers) * 100) : null;

  // The account contact card is about the *session's* account, so it is shown
  // only when that account is the provider whose panel this is — an operator
  // looking at the same route has no proof of their own to collect here.
  const query = await searchParams;
  const showAccountContact = user.role === 'PROVIDER';

  return (
    <ProviderShell
      user={user}
      providerId={provider.id}
      businessName={provider.businessName}
      active="profile"
      creditBalance={creditBalance}
      status={provider.status}
    >
      <nav className="pdash-crumbs" aria-label="Breadcrumb">
        <Link href="/providers/me">Panelim</Link>
        <span aria-hidden="true">/</span>
        <span>İşletme profili</span>
      </nav>

      <header className="pdash-page-head">
        <div className="panel-head-row">
          <div>
            <span className="kicker">İşletme profili</span>
            <h1 className="pdash-page-title">{provider.businessName}</h1>
            <p className="pdash-page-sub">
              <span className={providerStatusBadgeClass(provider.status)}>
                {statusLabel(provider.status)}
              </span>{' '}
              · {provider.city}/{provider.district}
            </p>
          </div>
          <Link className="pdash-btn pdash-btn-primary" href={`/providers/${provider.id}/edit`}>
            Profili düzenle
          </Link>
        </div>
      </header>

      <div className="split">
        <div className="split-main">
          <section className="pdash-detail-card">
            <h2>İşletme bilgileri</h2>
            <dl className="pdash-info-grid">
              <div className="pdash-info-row">
                <dt>Yetkili</dt>
                <dd>{provider.contactName}</dd>
              </div>
              <div className="pdash-info-row">
                <dt>Telefon</dt>
                <dd>{provider.phone}</dd>
              </div>
              <div className="pdash-info-row">
                <dt>E-posta</dt>
                <dd>{provider.email ?? '-'}</dd>
              </div>
              <div className="pdash-info-row">
                <dt>Merkez</dt>
                <dd>
                  {provider.city}/{provider.district}
                </dd>
              </div>
              {provider.addressNote ? (
                <div className="pdash-info-row">
                  <dt>Adres notu</dt>
                  <dd>{provider.addressNote}</dd>
                </div>
              ) : null}
              <div className="pdash-info-row">
                <dt>Tanıtım</dt>
                <dd>{provider.description ?? '-'}</dd>
              </div>
              {/* CMP-006 PR-C: type and masked number, "unspecified" for a legacy record. */}
              <div className="pdash-info-row">
                <dt>İşletme kaydı</dt>
                <dd>{describeBusinessRegistration(provider.businessRegistration)}</dd>
              </div>
            </dl>
          </section>

          {showAccountContact ? (
            <AccountContactCard
              providerId={provider.id}
              email={user.email}
              phone={user.phone}
              emailVerifiedAt={user.emailVerifiedAt ?? null}
              phoneVerifiedAt={user.phoneVerifiedAt ?? null}
              emailState={readParam(query, 'email')}
              phoneState={readParam(query, 'phone')}
              turnstile={readTurnstileWebConfig()}
            />
          ) : null}

          {showAccountContact ? (
            <section className="pdash-detail-card" aria-labelledby="provider-security-heading">
              <h2 id="provider-security-heading">Güvenlik</h2>
              <p className="pdash-card-sub">
                Şifrenizi değiştirdiğinizde bu tarayıcıdaki oturumunuz açık kalır, diğer cihazlardaki oturumlar
                kapatılır.
              </p>
              <div>
                <Link
                  className="pdash-btn pdash-btn-secondary pdash-btn-sm"
                  href="/account/password"
                  data-testid="provider-change-password"
                >
                  Şifre değiştir
                </Link>
              </div>
            </section>
          ) : null}

          <section className="pdash-detail-card">
            <h2>Hizmet kapsamı</h2>
            <div className="pdash-chip-list">
              {provider.serviceCategories.length === 0 ? (
                <span className="pdash-card-sub">Kategori seçilmemiş.</span>
              ) : (
                provider.serviceCategories.map((item) => (
                  <span className="tag tag-accent" key={item.id}>
                    {item.category.name}
                  </span>
                ))
              )}
            </div>

            {/*
              The services this provider joined before the marketplace released
              them. Its own block rather than a badge in the list above, because
              the two behave differently: one brings requests today and the other
              brings none at all, and a chip that looked the same would read as
              "no requests yet" instead of "not open yet".

              One sentence and no numbers. How many businesses stand behind an
              unreleased service, and how close it is to launching, is the
              operator's panel — nothing about a provider joining one makes that
              figure theirs.
            */}
            {(provider.upcomingServiceCategories ?? []).length > 0 ? (
              <>
                <h2 style={{ marginTop: 8 }}>Yakında açılacak hizmetlerim</h2>
                <div className="pdash-chip-list" data-testid="upcoming-service-categories">
                  {provider.upcomingServiceCategories!.map((item) => (
                    <span className="tag tag-neutral" key={item.id}>
                      {item.category.name}
                    </span>
                  ))}
                </div>
                <span className="pdash-card-sub">
                  Yakında açılacak — henüz talep alamaz.
                </span>
              </>
            ) : null}

            <h2 style={{ marginTop: 8 }}>Hizmet bölgeleri</h2>
            <div className="pdash-chip-list">
              {provider.serviceAreas.length === 0 ? (
                <span className="pdash-card-sub">Bölge tanımlı değil.</span>
              ) : (
                provider.serviceAreas.map((area) => (
                  <span className="tag tag-neutral" key={area.id}>
                    {serviceAreaLabel(area)}
                  </span>
                ))
              )}
            </div>
          </section>

          {provider.status === 'REJECTED' || provider.status === 'SUSPENDED' ? (
            <ProviderStatusNotice
              status={provider.status}
              rejection={provider.rejection}
              correctHref={`/providers/${provider.id}/edit`}
            />
          ) : null}
        </div>

        <aside className="split-rail" aria-label="İşletme kartı">
          <div className="rail-panel">
            <span className="avatar-sq" style={{ width: 68, height: 68, fontSize: 22 }} aria-hidden="true">
              {getInitials(provider.businessName)}
            </span>
            <div>
              <div className="pdash-brand-title">{provider.businessName}</div>
              <div className="pdash-brand-sub">
                {provider.city}/{provider.district}
              </div>
            </div>
            <div>
              <span className={provider.status === 'APPROVED' ? 'tag tag-ink' : 'tag tag-neutral'}>
                {provider.status === 'APPROVED' ? 'Onaylı işletme' : statusLabel(provider.status)}
              </span>
            </div>

            <div className="metric-strip" style={{ margin: '8px 0 0' }}>
              <div className="metric-cell" style={{ padding: 16 }}>
                <span className="metric-label">Teklif</span>
                <span className="metric-value" style={{ fontSize: 24 }}>
                  {totalOffers ?? '—'}
                </span>
              </div>
              <div className="metric-cell" style={{ padding: 16 }}>
                <span className="metric-label">Kazanılan</span>
                <span className="metric-value" style={{ fontSize: 24 }}>
                  {wonOffers ?? '—'}
                </span>
              </div>
              <div className="metric-cell" style={{ padding: 16 }}>
                <span className="metric-label">Kazanma</span>
                <span className="metric-value" style={{ fontSize: 24 }}>
                  {winRate === null ? '—' : `%${winRate}`}
                </span>
              </div>
              <div className="metric-cell" style={{ padding: 16 }}>
                <span className="metric-label">Kategori</span>
                <span className="metric-value" style={{ fontSize: 24 }}>
                  {/*
                    Live categories only. An unreleased one brings no request, so
                    counting it here would promise matches that cannot come.
                  */}
                  {provider.serviceCategories.length}
                </span>
              </div>
            </div>
          </div>

          {reviewSummary ? (
            <div className="rail-panel" data-testid="profile-review-summary">
              <span className="rail-title">Değerlendirmeler</span>
              <ReviewSummaryCard summary={reviewSummary} showDistribution={false} />
              <Link
                className="pdash-btn pdash-btn-secondary pdash-btn-block"
                href={`/providers/${provider.id}/degerlendirmeler`}
              >
                Tümünü gör
              </Link>
            </div>
          ) : null}

          <div className="rail-note">
            <strong>Profilini güçlendir.</strong> Tanıtım metnini doldur, hizmet kategorilerini ve
            bölgelerini güncel tut: eşleşme bu iki alana göre yapılır.
          </div>
        </aside>
      </div>
    </ProviderShell>
  );
}

/** The same rule for the rating: a failure hides the card, never shows a zero. */
async function safeReviewSummary(providerId: string): Promise<ReviewSummary | null> {
  try {
    return await apiFetch<ReviewSummary>(`/providers/${providerId}/reviews/summary`);
  } catch {
    return null;
  }
}

function readParam(params: Record<string, string | string[] | undefined>, key: string): string | null {
  const value = params[key];
  const single = Array.isArray(value) ? value[0] : value;
  return single ? single : null;
}

function getInitials(value: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  if (!cleaned) return 'H';
  const parts = cleaned.split(/\s+/).slice(0, 2);
  return parts.map((p) => p.charAt(0).toLocaleUpperCase('tr-TR')).join('') || 'H';
}

import Link from 'next/link';
import { apiFetch, fetchOrNotFound, requireAdmin, type ProviderProfile } from '../../../../lib/api';
import { LockedField } from '../../../../components/detail-form-footer';
import { PageHeader } from '../../../../components/page-header';
import { FieldRefusal, RefusalForm, RefusalSubmit } from '../../../../components/refusal-form';
import { SectionCard } from '../../../../components/section-card';
import { updateProviderDetailsAction } from '../../actions';
import { ProvinceDistrictFields, type ProvinceWithDistricts } from './province-district-fields';

/**
 * A-07 — a provider's business details, corrected by staff.
 *
 * PROVIDERS_WRITE, on top of the detail read the form is filled from. Services
 * are bound one by one on the detail screen, the business registration has its
 * own history, and service areas stay the provider's: none of them is on this
 * form, so none can be lost by it. Every saved change names who made it, in
 * the provider's "Neler oldu" tab.
 */
export default async function ProviderEditPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdmin('PROVIDERS_READ_DETAIL', 'PROVIDERS_WRITE');
  const { id } = await params;
  const [provider, provinces] = await Promise.all([
    fetchOrNotFound(() => apiFetch<ProviderProfile>(`/providers/${id}/admin-detail`)),
    apiFetch<ProvinceWithDistricts[]>('/locations/provinces'),
  ]);

  return (
    <main className="provider-edit-page">
      <PageHeader
        title="İşletme bilgilerini düzenle"
        subtitle={provider.businessName}
        info="İletişim ve tanıtım bilgileri buradan düzeltilir. Hizmet kategorileri işletmenin kendi sayfasından eklenip çıkarılır; işletme kaydı ve hizmet bölgeleri bu formdan etkilenmez."
      />
      <SectionCard title="İşletme bilgileri">
        <RefusalForm
          action={updateProviderDetailsAction}
          className="compact-form compact-form-wide"
          testId="provider-edit-form"
        >
          <input type="hidden" name="providerId" value={provider.id} />
          <div className="compact-field-grid">
            <label className="field field-6">
              <span>İşletme adı</span>
              <input name="businessName" required maxLength={200} defaultValue={provider.businessName} />
            </label>
            <label className="field field-6">
              <span>Yetkili kişi</span>
              <input name="contactName" required maxLength={200} defaultValue={provider.contactName} />
            </label>
            <label className="field field-6">
              <span>Telefon</span>
              <input name="phone" type="tel" required defaultValue={provider.phone} />
              <span className="help-text">
                İşletmenin iletişim numarasıdır; hesabın giriş numarasını değiştirmez.
              </span>
            </label>
            {provider.claimedAt ? (
              <>
                {/* Sent back as it is: a claimed application's address is frozen, and an absent one would read as cleared. */}
                <input type="hidden" name="email" value={provider.email ?? ''} />
                <LockedField
                  className="field field-6"
                  label="E-posta"
                  value={provider.email ?? '—'}
                  help="Başvuru bu adresle sahiplenildi; adres sonradan değiştirilemez."
                  testId="provider-edit-email-locked"
                />
              </>
            ) : (
              <label className="field field-6">
                <span>E-posta</span>
                <input name="email" type="email" maxLength={320} defaultValue={provider.email ?? ''} />
                <span className="help-text">Sahiplenme daveti bu adrese gönderilir.</span>
                <FieldRefusal field="email" />
              </label>
            )}
            <ProvinceDistrictFields provinces={provinces} city={provider.city} district={provider.district} />
            <label className="field field-12">
              <span>Adres notu</span>
              <textarea name="addressNote" rows={2} maxLength={1000} defaultValue={provider.addressNote ?? ''} />
            </label>
            <label className="field field-12">
              <span>Tanıtım metni</span>
              <textarea name="description" rows={6} maxLength={5000} defaultValue={provider.description ?? ''} />
              <span className="help-text">İşletmenin herkese açık sayfasında görünür.</span>
            </label>
          </div>
          <div className="compact-actions">
            <RefusalSubmit className="btn btn-primary">Bilgileri kaydet</RefusalSubmit>
            <Link className="btn btn-secondary" href={`/providers/${provider.id}`}>
              Vazgeç
            </Link>
          </div>
        </RefusalForm>
      </SectionCard>
    </main>
  );
}

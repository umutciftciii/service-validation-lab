import type { ReactNode } from 'react';
import type { ProvinceWithDistricts } from '../../lib/locations';
import { FieldError } from './application-form';
import { BusinessRegistrationFields } from './business-registration-fields';
import { CityDistrictFields } from './city-district-fields';
import { ServiceAreaFields } from './service-area-fields';
import { NEIGHBORHOOD_SCOPE_MATCHING_HINT } from './service-area-matching-hint';

type ProviderApplicationFieldsProps = {
  /** Every province with its districts, loaded by the page from the API. */
  provinces: ProvinceWithDistricts[];
  /**
   * Whether the contact address is mandatory. True whenever the application
   * will have no owning account and the claim flow is on — the link mailed to
   * that address is then the only thing that can ever hand the application back
   * to whoever submitted it.
   */
  emailRequired: boolean;
  /**
   * Section 04. The two forms differ here and nowhere else: the open form lets
   * an applicant tick the services they want, and the invited one states the
   * single service the invitation named, because that binding is the server's
   * to derive and not the applicant's to choose.
   */
  serviceScope: ReactNode;
  /**
   * MATCH-001: the sentence about remote services beside the area picker, or
   * nothing. Built by the caller, which knows which services it offers.
   */
  serviceAreaNote?: ReactNode;
};

/**
 * The provider application form, minus the one section the two callers differ
 * on.
 *
 * Extracted rather than copied when the invitation flow gained a second form.
 * Two hand-maintained copies of a form whose field names are the API contract
 * is how one of them quietly stops sending a service area, or asks for a
 * district the address validator will refuse — and the applicant finds out as a
 * 400 with no field attached to it. One component means the invited
 * form cannot drift from the form this marketplace has been taking applications
 * with all along.
 *
 * Nothing here validates anything; what the API refuses is shown under the
 * field it is about ({@link FieldError}, H-03). Every rule these fields exist to satisfy —
 * that the province and district are a real pair, that at least one service
 * area is given, that a guest application carries a reachable address — is
 * enforced by the API against the stored data, and is enforced identically for
 * both forms because both go through ProvidersService.prepareApplication.
 */
export function ProviderApplicationFields({
  provinces,
  emailRequired,
  serviceScope,
  serviceAreaNote = null,
}: ProviderApplicationFieldsProps) {
  return (
    <>
      <section className="provider-apply-card">
        <div className="provider-apply-card-head">
          <h2 className="provider-apply-card-title">
            <span className="provider-apply-card-num">01</span>
            İşletme bilgileri
          </h2>
          <p className="provider-apply-card-subtitle">İşletmenizi tanıtacak temel bilgiler.</p>
        </div>
        <div className="provider-apply-grid">
          <label className="provider-apply-field">
            <span className="provider-apply-label">
              İşletme adı <span className="provider-apply-required">*</span>
            </span>
            <input
              className="provider-apply-input"
              name="businessName"
              required
              placeholder="Örn. Yıldız Klima"
            />
            <FieldError name="businessName" />
          </label>
          <label className="provider-apply-field">
            <span className="provider-apply-label">
              Yetkili kişi <span className="provider-apply-required">*</span>
            </span>
            <input
              className="provider-apply-input"
              name="contactName"
              required
              placeholder="Ad Soyad"
            />
            <FieldError name="contactName" />
          </label>
          {/* CMP-006 PR-C: the canonical business registration. */}
          <BusinessRegistrationFields
            classNames={{
              field: 'provider-apply-field',
              label: 'provider-apply-label',
              input: 'provider-apply-input',
              help: 'provider-apply-help',
              required: 'provider-apply-required',
            }}
          />
          <label className="provider-apply-field provider-apply-field-full">
            <span className="provider-apply-label">Açıklama</span>
            <textarea
              className="provider-apply-textarea"
              name="description"
              placeholder="Müşterilerinize işletmenizden kısaca bahsedin."
            />
            <FieldError name="description" />
          </label>
        </div>
      </section>

      <section className="provider-apply-card">
        <div className="provider-apply-card-head">
          <h2 className="provider-apply-card-title">
            <span className="provider-apply-card-num">02</span>
            İletişim
          </h2>
          <p className="provider-apply-card-subtitle">
            Onay ve talep bildirimleri bu bilgilere gider.
          </p>
        </div>
        <div className="provider-apply-grid">
          <label className="provider-apply-field">
            <span className="provider-apply-label">
              Telefon <span className="provider-apply-required">*</span>
            </span>
            <input
              className="provider-apply-input"
              name="phone"
              required
              placeholder="05XX XXX XX XX"
            />
            <FieldError name="phone" />
          </label>
          <label className="provider-apply-field">
            <span className="provider-apply-label">
              E-posta{' '}
              {emailRequired ? <span className="provider-apply-required">*</span> : null}
            </span>
            <input
              className="provider-apply-input"
              name="email"
              type="email"
              required={emailRequired}
              placeholder="ornek@firma.com"
            />
            <FieldError name="email" />
            {emailRequired ? (
              <span className="provider-apply-help">
                Başvuruyu hesabınıza bağlayan bağlantıyı bu adrese göndereceğiz.
              </span>
            ) : null}
          </label>
        </div>
      </section>

      <section className="provider-apply-card">
        <div className="provider-apply-card-head">
          <h2 className="provider-apply-card-title">
            <span className="provider-apply-card-num">03</span>
            Adres
          </h2>
          <p className="provider-apply-card-subtitle">İşletmenin merkez adresi.</p>
        </div>
        <div className="provider-apply-grid">
          <CityDistrictFields
            provinces={provinces}
            cityName="city"
            districtName="district"
            cityError={<FieldError name="city" />}
            districtError={<FieldError name="district" />}
            labels={{
              city: (
                <>
                  İl <span className="provider-apply-required">*</span>
                </>
              ),
              district: (
                <>
                  İlçe <span className="provider-apply-required">*</span>
                </>
              ),
            }}
            classNames={{
              field: 'provider-apply-field',
              label: 'provider-apply-label',
              select: 'sel',
            }}
          />
          <label className="provider-apply-field provider-apply-field-full">
            <span className="provider-apply-label">Adres notu</span>
            <textarea
              className="provider-apply-textarea"
              name="addressNote"
              placeholder="Müşterilerin sizi bulması için ek bilgi"
            />
            <FieldError name="addressNote" />
          </label>
        </div>
      </section>

      {serviceScope}

      <section className="provider-apply-card">
        <div className="provider-apply-card-head">
          <h2 className="provider-apply-card-title">
            <span className="provider-apply-card-num">05</span>
            Hizmet bölgeleri
          </h2>
          <p className="provider-apply-card-subtitle">
            Hizmet vermek istediğiniz bölgeleri ekleyin. İl geneli, ilçe geneli veya tek bir
            mahalle seçebilirsiniz; yerinde verdiğiniz hizmetler için en az bir bölge gerekir.
          </p>
          <p className="provider-apply-card-subtitle" data-testid="service-area-matching-hint">
            {NEIGHBORHOOD_SCOPE_MATCHING_HINT}
          </p>
        </div>
        {serviceAreaNote}
        {/*
          The district stays optional, and so does the neighbourhood under it: a
          service area with no district means the whole province, and one with
          no neighbourhood means the whole district — which is what
          `matchesProviderArea` reads those nulls as. Making either mandatory
          would quietly take the wider coverage away from anyone who wanted it.
          (B-02: a neighbourhood area also takes the district's requests that
          name no neighbourhood — the hint above says so.)
        */}
        <ServiceAreaFields
          provinces={provinces}
          classNames={{
            field: 'provider-apply-field',
            label: 'provider-apply-label',
            select: 'sel',
          }}
        />
        <FieldError name="serviceAreas" />
      </section>
    </>
  );
}

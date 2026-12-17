import { BUSINESS_REGISTRATION_ERROR_MESSAGES, businessRegistrationErrorKey } from './business-registration';

/**
 * H-03: what a refused application or profile save says, and under which field.
 *
 * The forms stay on the screen with everything the person entered; this turns
 * the API's refusal into one sentence per field it is about. A refusal that is
 * about no field, or that this table does not know, is a sentence above the
 * form. Nothing the person typed is in the state.
 */
export const APPLICATION_FIELDS = [
  'businessName',
  'contactName',
  'phone',
  'email',
  'city',
  'district',
  'addressNote',
  'description',
  'categoryIds',
  'serviceAreas',
  'businessRegistrationType',
  'businessRegistrationNumber',
] as const;

export type ApplicationField = (typeof APPLICATION_FIELDS)[number];

export type ApplicationFormState = {
  /** Above the form. Null until a submission is refused. */
  message: string | null;
  errors: Partial<Record<ApplicationField, string>>;
};

export const IDLE_APPLICATION_STATE: ApplicationFormState = { message: null, errors: {} };

const FIELD_SENTENCES: Record<ApplicationField, string> = {
  businessName: 'İşletme adını girin.',
  contactName: 'Yetkili kişinin adını ve soyadını girin.',
  phone: 'Geçerli bir telefon numarası girin.',
  email: 'Geçerli bir e-posta adresi girin.',
  city: 'İl seçin.',
  district: 'İlçe seçin.',
  addressNote: 'Adres notunu kontrol edin.',
  description: 'Açıklamayı kontrol edin.',
  categoryIds: 'En az bir hizmet seçin.',
  serviceAreas: 'Hizmet bölgelerini kontrol edin.',
  businessRegistrationType: BUSINESS_REGISTRATION_ERROR_MESSAGES['registration-type'],
  businessRegistrationNumber: BUSINESS_REGISTRATION_ERROR_MESSAGES['registration-number-invalid'],
};

const ADDRESS_SENTENCE = 'Seçilen il ve ilçe birlikte geçerli bir adres oluşturmuyor.';
const AREA_SENTENCE = 'Seçilen hizmet bölgesi geçerli bir il, ilçe ve mahalle birleşimi değil.';

/** The API's English field names, as `requireString` writes them. */
const ENGLISH_FIELDS: [RegExp, ApplicationField][] = [
  [/^Business name /, 'businessName'],
  [/^Contact name /, 'contactName'],
  [/^Phone /, 'phone'],
  [/^City /, 'city'],
  [/^District /, 'district'],
  [/^Category ID /, 'categoryIds'],
];

const SUMMARY = 'Form gönderilmedi. Girdikleriniz duruyor; işaretli alanları düzeltip yeniden gönderin.';
const GENERIC = 'Form gönderilemedi. Girdikleriniz duruyor; bilgileri kontrol edip yeniden deneyin.';
const UNAVAILABLE = 'Şu anda işlem tamamlanamadı. Girdikleriniz duruyor; birkaç dakika sonra yeniden deneyin.';

const only = (message: string): ApplicationFormState => ({ message, errors: {} });

export function applicationFormState(status: number, body: string): ApplicationFormState {
  const { code, messages } = parseBody(body);

  if (status === 429) return only('Kısa sürede çok fazla deneme yapıldı. Girdikleriniz duruyor; biraz sonra yeniden deneyin.');
  if (status === 401) return only('Oturumunuz sona ermiş. Başka bir sekmede giriş yapıp bu formu yeniden gönderin.');
  if (status === 403) {
    return only('Bu hesapla hizmet veren başvurusu gönderilemiyor. Hizmet veren hesabınızla giriş yapın.');
  }
  if (status >= 500) return only(UNAVAILABLE);

  if (code === 'PROVIDER_INVITE_ALREADY_USED') {
    return only(
      'Bu davet bağlantısı başka bir başvuruda kullanıldı. Başvurunuz kaydedilmedi; bağlantıyı ileten kişiden yeni bir davet isteyin.',
    );
  }

  const errors: ApplicationFormState['errors'] = {};
  const add = (field: ApplicationField, sentence: string) => {
    errors[field] ??= sentence;
  };

  const registration = businessRegistrationErrorKey(body);
  if (registration) {
    add(
      registration === 'registration-type' ? 'businessRegistrationType' : 'businessRegistrationNumber',
      BUSINESS_REGISTRATION_ERROR_MESSAGES[registration],
    );
  } else if (code === 'EMAIL_ROLE_CONFLICT') {
    add('email', 'Bu e-posta başka türde bir hesap için kullanılıyor. Farklı bir e-posta adresi girin.');
  } else if (code === 'PROVIDER_EMAIL_REQUIRED') {
    add('email', 'Geçerli bir e-posta adresi girin; başvurunuzu bu adrese bağlayacağız.');
  } else {
    for (const message of messages) placeMessage(message, add);
  }

  if (Object.keys(errors).length > 0) return { message: SUMMARY, errors };

  // A conflict the API words in Turkish for the person at the form.
  if (status === 409 && messages[0] && isTurkish(messages[0])) return only(messages[0]);
  return only(GENERIC);
}

function placeMessage(message: string, add: (field: ApplicationField, sentence: string) => void) {
  // class-validator: "businessName should not be empty", "serviceAreas.0.city …".
  const named = APPLICATION_FIELDS.find((field) => new RegExp(`^${field}\\b`).test(message));
  if (named) {
    add(named, named === 'serviceAreas' && message.includes('geçerli bir adres') ? AREA_SENTENCE : FIELD_SENTENCES[named]);
    return;
  }

  const english = ENGLISH_FIELDS.find(([pattern]) => pattern.test(message));
  if (english) {
    add(english[1], FIELD_SENTENCES[english[1]]);
    return;
  }

  if (/categoryId|Category IDs/.test(message)) {
    add(
      'categoryIds',
      message.includes('active categories')
        ? 'Seçtiğiniz hizmetlerden biri artık başvuruya açık değil. Seçiminizi gözden geçirin.'
        : FIELD_SENTENCES.categoryIds,
    );
  } else if (/hizmet bölgesi|bölgesini kapsıyor/i.test(message)) {
    add('serviceAreas', message);
  } else if (message.includes('geçerli bir adres oluşturmuyor')) {
    add('district', ADDRESS_SENTENCE);
  } else if (/telefon/i.test(message)) {
    add('phone', message);
  } else if (/e-posta/i.test(message)) {
    add('email', message);
  }
}

const isTurkish = (message: string) => /[çğıöşüÇĞİÖŞÜ]/.test(message);

function parseBody(body: string): { code: string | null; messages: string[] } {
  try {
    const parsed = JSON.parse(body) as { code?: unknown; message?: unknown };
    const list = Array.isArray(parsed.message) ? parsed.message : [parsed.message];
    return {
      code: typeof parsed.code === 'string' ? parsed.code : null,
      messages: list.filter((item): item is string => typeof item === 'string'),
    };
  } catch {
    return { code: null, messages: [] };
  }
}

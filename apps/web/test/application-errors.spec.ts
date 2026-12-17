import { describe, expect, it } from 'vitest';
import { applicationFormState, type ApplicationField } from '../lib/application-errors';

const refused = (message: unknown, extra: object = {}, status = 400) =>
  applicationFormState(status, JSON.stringify({ statusCode: status, message, ...extra }));

/** H-03: every refusal the application endpoints give lands under its field. */
describe('a refused application names the field', () => {
  it.each<[ApplicationField, unknown, object?, number?]>([
    ['businessName', ['businessName should not be empty']],
    ['businessName', 'Business name is required'],
    ['contactName', 'Contact name cannot be empty'],
    ['phone', 'Telefon numarası geçerli görünmüyor. Örnek: 0555 123 45 67'],
    ['phone', ['phone must be a string']],
    ['email', 'Geçerli bir e-posta adresi girin.', { code: 'PROVIDER_EMAIL_REQUIRED' }],
    ['email', 'x', { code: 'EMAIL_ROLE_CONFLICT' }, 409],
    ['email', 'Sahiplenilmiş bir başvurunun e-posta adresi değiştirilemez. Diğer bilgileri güncelleyebilirsiniz.', {}, 409],
    ['city', ['city should not be empty']],
    ['district', 'Seçilen il ve ilçe birlikte geçerli bir adres oluşturmuyor.'],
    ['district', ['Seçilen il, ilçe ve mahalle birlikte geçerli bir adres oluşturmuyor.']],
    ['categoryIds', 'At least one categoryId is required'],
    ['categoryIds', 'Category IDs must reference active categories'],
    ['serviceAreas', 'En az bir hizmet bölgesi eklemelisiniz.'],
    ['serviceAreas', 'Seçilen hizmet bölgesi geçerli bir il/ilçe/mahalle birleşimi değil.'],
    ['serviceAreas', 'Ankara geneli zaten Çankaya, Ankara bölgesini kapsıyor. İkisini birlikte ekleyemezsiniz.'],
    ['serviceAreas', ['serviceAreas.0.Seçilen il, ilçe ve mahalle birlikte geçerli bir adres oluşturmuyor.']],
    ['businessRegistrationType', 'x', { code: 'BUSINESS_REGISTRATION_TYPE_REQUIRED' }],
    ['businessRegistrationNumber', 'x', { code: 'BUSINESS_REGISTRATION_NUMBER_INVALID' }],
  ])('%s ← %j', (field, message, extra = {}, status = 400) => {
    const state = refused(message, extra, status);
    expect(Object.keys(state.errors)).toEqual([field]);
    expect(state.errors[field]).toMatch(/[.!7]$/);
    // Turkish for the person at the form, never class-validator's English.
    expect(state.errors[field]).not.toMatch(/should|must|required|Category/);
    expect(state.message).toContain('Girdikleriniz duruyor');
  });

  it('keeps every field of one refusal, one sentence each', () => {
    const state = refused(['businessName should not be empty', 'businessName must be a string', 'city should not be empty']);
    expect(Object.keys(state.errors).sort()).toEqual(['businessName', 'city']);
  });

  it.each([
    [401, 'Oturumunuz'],
    [403, 'Bu hesapla'],
    [429, 'çok fazla deneme'],
    [500, 'birkaç dakika sonra'],
    [400, 'Form gönderilemedi'],
  ])('a %i about no field is one sentence above the form', (status, text) => {
    const state = applicationFormState(status, '<html>not json</html>');
    expect(state.errors).toEqual({});
    expect(state.message).toContain(text);
  });

  it('a spent invitation and a second profile say so', () => {
    expect(refused('x', { code: 'PROVIDER_INVITE_ALREADY_USED' }, 409).message).toContain('yeni bir davet');
    expect(refused('Bu hesap için zaten bir hizmet veren profili var.', {}, 409)).toEqual({
      message: 'Bu hesap için zaten bir hizmet veren profili var.',
      errors: {},
    });
  });
});

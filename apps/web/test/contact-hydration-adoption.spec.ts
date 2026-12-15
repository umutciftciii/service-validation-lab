import { describe, expect, it } from 'vitest';
import { adoptTypedContact, EMPTY_ALTERNATE_CONTACT } from '../app/request-fields/contact-section';

/**
 * FORM-HYDRATION-001: what the guest fields held in the DOM when React took
 * them over, against the form's state. The DOM wins where they differ — it is
 * what the visitor typed (or autofill filled) before the scripts arrived.
 */
describe('adoptTypedContact', () => {
  it('adopts all three fields typed before hydration', () => {
    expect(
      adoptTypedContact(EMPTY_ALTERNATE_CONTACT, { name: 'Ahmet Yılmaz', phone: '05551112233', email: 'a@x.test' }),
    ).toEqual({ name: 'Ahmet Yılmaz', phone: '05551112233', email: 'a@x.test' });
  });

  it('keeps the state of a field the visitor did not touch, so one field never resets another', () => {
    expect(adoptTypedContact({ name: '', phone: '05551112233', email: '' }, { name: 'Ahmet', phone: '05551112233', email: '' })).toEqual({
      name: 'Ahmet',
      phone: '05551112233',
      email: '',
    });
  });

  it('adopts nothing when the DOM and the state agree — an ordinary load, a prefilled number included', () => {
    expect(adoptTypedContact(EMPTY_ALTERNATE_CONTACT, { name: '', phone: '', email: '' })).toBeNull();
    expect(
      adoptTypedContact({ name: '', phone: '05551112233', email: '' }, { name: '', phone: '05551112233', email: '' }),
    ).toBeNull();
  });

  it('adopts a prefilled number the visitor cleared or changed before hydration', () => {
    expect(adoptTypedContact({ name: '', phone: '05551112233', email: '' }, { name: '', phone: '', email: '' })).toEqual({
      name: '',
      phone: '',
      email: '',
    });
    expect(
      adoptTypedContact({ name: '', phone: '05551112233', email: '' }, { name: '', phone: '05559998877', email: '' }),
    ).toEqual({ name: '', phone: '05559998877', email: '' });
  });

  it('keeps the state where there is no field to read (the signed-in branch renders none)', () => {
    expect(adoptTypedContact({ name: 'A', phone: '1', email: 'e' }, {})).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { incidentSupportHref, initialSupportSubject, matchSupportHref, supportReferenceQuery } from '../lib/support-subject';

/** N-02: a support link carries a number; the form writes the words. */

const queryOf = (href: string) => Object.fromEntries(new URL(href, 'https://taktic.example').searchParams);

describe('support links about a match', () => {
  it('turn a reference into a subject', () => {
    expect(initialSupportSubject(queryOf(matchSupportHref('TR-2026-000123')))).toBe('Eşleşmeyle ilgili sorun: TR-2026-000123');
    expect(initialSupportSubject(queryOf(matchSupportHref('#A1B2C3')))).toBe('Eşleşmeyle ilgili sorun: #A1B2C3');
    expect(initialSupportSubject(queryOf(incidentSupportHref('INC-2026-000007')))).toBe('Hizmet aksaklığı bildirimi: INC-2026-000007');
  });

  it('never put a stranger’s text in the form', () => {
    for (const talep of ['Hesabınız kapatıldı, arayın', '<b>x</b>', 'A'.repeat(41), '', ['TR-2026-000123']]) {
      expect(initialSupportSubject({ talep })).toBe('');
      expect(supportReferenceQuery({ talep })).toEqual({});
    }
  });
});

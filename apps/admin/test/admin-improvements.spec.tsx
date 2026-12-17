import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatOptionLines, optionKeyFromLabel, parseOptionLines } from '../app/categories/question-options';
import { describeAuditEntry } from '../components/audit-timeline';
import { readRefusal, refusalSentence } from '../lib/api-refusal';
import type { AdminAuditEntry } from '../lib/api';
import { offerRefundErrorKey, offerRefundErrorMessage } from '../lib/status-conflicts';

/** Gap analysis package 11: A-02's timeline, A-04's refusals, A-05's options. */

const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const refused = (status: number, body: unknown) => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('A-04: a refusal in words', () => {
  it('prefers the screen’s sentence for a code, then the API’s Turkish one, then the fallback', () => {
    const say = (status: number, body: unknown) => refusalSentence(readRefusal(refused(status, body))!, 'Olmadı.', { BILINEN: 'Kod cümlesi.' });
    expect(say(409, { code: 'BILINEN', message: 'Başka bir cümle.' })).toBe('Kod cümlesi.');
    expect(say(400, { message: 'Soru anahtarı geçersiz.' })).toBe('Soru anahtarı geçersiz.');
    // class-validator answers an array; only a Turkish sentence of it is shown.
    expect(say(400, { message: ['phone must be a string', 'İlçe seçin.'] })).toBe('İlçe seçin.');
    expect(say(400, { message: ['limit must be a positive integer'] })).toBe('Olmadı.');
    expect(say(400, { message: 'limit must be a positive integer up to 500' })).toBe('Olmadı.');
    expect(say(500, { message: 'Sunucu içi ayrıntı: şifre' })).toBe('Olmadı.');
    expect(say(502, '<html>Bad gateway</html>')).toBe('Olmadı.');
  });

  it('is not an answer when the API never answered', () => {
    expect(readRefusal(new Error('fetch failed'))).toBeNull();
    expect(readRefusal(null)).toBeNull();
  });

  it.each([
    [400, { code: 'CREDIT_BALANCE_LIMIT_EXCEEDED' }, 'creditBalanceLimit'],
    [409, { code: 'FAILED_MATCH_NOT_REFUNDABLE' }, 'failedMatch'],
    [409, { message: 'Offer credit already refunded' }, 'alreadyRefunded'],
    [400, { message: 'Offer has no credit spend to refund' }, 'nothingToRefund'],
    [500, {}, 'failed'],
  ])('names an offer refund refused with %s %j', (status, body, key) => {
    expect(offerRefundErrorKey(readRefusal(refused(status, body)))).toBe(key);
    expect(offerRefundErrorMessage(key)).toMatch(/İade yapıl(ma|ama)dı/);
  });

  it('draws nothing for an unknown refund error in the address', () => {
    expect(offerRefundErrorMessage('<script>')).toBeNull();
    expect(offerRefundErrorKey(null)).toBeNull();
  });
});

describe('A-05: options line by line', () => {
  it('reads a label per line and makes its key', () => {
    expect(parseOptionLines('Montaj\n\n  Arıza onarımı \r\nDiğer / bilmiyorum')).toEqual({
      ok: true,
      options: [
        { key: 'montaj', label: 'Montaj' },
        { key: 'ariza-onarimi', label: 'Arıza onarımı' },
        { key: 'diger-bilmiyorum', label: 'Diğer / bilmiyorum' },
      ],
    });
    expect(optionKeyFromLabel('IŞIK Çözümü')).toBe('isik-cozumu');
  });

  it('writes stored options out with their keys and reads the same back', () => {
    const options = [
      { key: 'kombi', label: 'Kombi | duvar tipi' },
      { key: 'oda_2', label: '2 oda' },
    ];
    expect(parseOptionLines(formatOptionLines(options))).toEqual({ ok: true, options });
    expect(formatOptionLines(null)).toBe('');
  });

  it.each([
    ['', /en az bir seçenek/],
    ['Montaj\n| bakim', /2\. satırda seçeneğin adı yok/],
    ['Montaj | Türkçe Anahtar', /1\. satırdaki anahtar geçersiz/],
    ['Montaj\n???', /2\. satırdaki seçenekten anahtar üretilemedi/],
    ['Montaj\nBakım\nmontaj', /1\. ve 3\. satırlar aynı seçenek/],
  ])('says which line is wrong in %j', (text, message) => {
    const result = parseOptionLines(text);
    expect(result.ok).toBe(false);
    expect((result as { message: string }).message).toMatch(message);
  });
});

describe('A-02: what the history says', () => {
  const entry = (overrides: Partial<AdminAuditEntry>): AdminAuditEntry => ({
    id: 'a',
    domain: 'SERVICE_REQUEST',
    action: 'STATUS_CHANGED',
    actor: { id: 'u', name: 'Operatör' },
    target: null,
    changes: [],
    reason: null,
    createdAt: '2026-12-17T10:00:00.000Z',
    ...overrides,
  });

  it('names a request’s move and its reason', () => {
    const { title, note } = describeAuditEntry(
      entry({ changes: [{ field: 'status', from: 'IN_REVIEW', to: 'REJECTED' }], reason: 'Deneme kaydı' }),
    );
    expect(html(title)).toMatch(/^Durum: .+ → .+/);
    expect(html(title)).not.toContain('REJECTED');
    expect(html(note)).toContain('Gerekçe: Deneme kaydı');
  });

  it('names the question a category entry is about', () => {
    const { title, note } = describeAuditEntry(
      entry({
        domain: 'CATEGORY',
        action: 'UPDATED',
        question: { id: 'q', name: 'Ne yapılacak?' },
        changes: [{ field: 'questionType', from: 'TEXT', to: 'SELECT' }],
      }),
    );
    expect(title).toBe('Soru: güncellendi');
    const text = html(note);
    expect(text).toContain('Ne yapılacak?');
    expect(text).toContain('Cevap tipi');
    expect(text).toContain('Tek seçim');
  });

  it('tells a provider’s corrected details and services from its status', () => {
    const ref = { id: 'c', name: 'Klima' };
    const added = describeAuditEntry(
      entry({ domain: 'PROVIDER', action: 'CATEGORY_ADDED', changes: [{ field: 'serviceCategory', from: null, to: ref }] }),
    );
    expect([added.title, added.note]).toEqual(['Hizmet eklendi', 'Klima']);
    const removed = describeAuditEntry(
      entry({ domain: 'PROVIDER', action: 'CATEGORY_REMOVED', changes: [{ field: 'serviceCategory', from: ref, to: null }] }),
    );
    expect([removed.title, removed.note]).toEqual(['Hizmet çıkarıldı', 'Klima']);
    const details = describeAuditEntry(
      entry({ domain: 'PROVIDER', action: 'DETAILS_UPDATED', changes: [{ field: 'phone', from: '1', to: '2' }] }),
    );
    expect(details.title).toBe('İşletme bilgileri düzeltildi');
    expect(html(details.note)).toContain('Telefon');
  });
});

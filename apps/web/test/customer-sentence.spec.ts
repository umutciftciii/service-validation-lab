import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatWait } from '../app/account/profile/format-wait';
import { readApiMessage } from '../app/api-base';
import { ListLoadError } from '../app/providers/list-load-error';
import { readListOrNull } from '../app/providers/provider-data';
import { ApiError } from '../lib/api';
import { describeApiRefusal } from '../lib/api-refusal';
import { customerSentence } from '../lib/customer-sentence';
import { requestRefusalText } from '../lib/request-refusal-text';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

vi.mock('next/headers', () => ({ cookies: async () => ({ toString: () => '', getAll: () => [], get: () => undefined }) }));

afterEach(() => vi.restoreAllMocks());

/** M-09: what may reach a person from an API body, and what is worded here instead. */
describe('customerSentence', () => {
  it.each([
    'Bu teklif geri çekildi; işlem yapılamaz.',
    'Çok hızlı mesaj gönderiyorsunuz. Lütfen 30 saniye bekleyin.',
    'Not en fazla 500 karakter olabilir. On dakika sonra deneyin.',
    'Bu telefon numarası başka bir hesapta kayıtlı.',
    '“Kaç oda?” sorusunu yanıtlayın.',
    'Talep bu sayfa açıldıktan sonra değişti; iptal uygulanmadı.',
    'Seçilen il, ilçe ve mahalle birlikte geçerli bir adres oluşturmuyor.',
  ])('keeps the API’s own sentence: %s', (message) => {
    expect(customerSentence(` ${message} `)).toBe(message);
  });

  it.each([
    'customerEmail must be an email',
    'property foo should not exist',
    'ThrottlerException: Too Many Requests',
    'Service request not found',
    'Phone is required',
    'Forbidden resource',
    'An offer on this request changed while it was being cancelled',
    'Internal server error',
    '',
    undefined,
    42,
  ])('drops what was not written for a reader: %s', (message) => {
    expect(customerSentence(message)).toBeNull();
  });
});

describe('a refused request', () => {
  const text = (status: number, body: unknown) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return requestRefusalText(describeApiRefusal('service-requests', new ApiError(status, JSON.stringify(body))));
  };

  it('names the field class-validator complained about, in Turkish', () => {
    expect(text(400, { message: ['customerEmail must be an email'] })).toBe('Geçerli bir e-posta adresi girin.');
    expect(text(400, { message: ['answers must be an array'] })).toBe(
      'Hizmetle ilgili soruların yanıtlarını kontrol edin.',
    );
  });

  it('falls back to the general sentence for anything else in English', () => {
    expect(text(400, { message: 'property foo should not exist' })).toBe(
      'Talebiniz gönderilemedi. Bilgileri kontrol edip tekrar deneyin.',
    );
  });
});

it('readApiMessage never answers with a body that is not the API’s JSON', async () => {
  await expect(readApiMessage(new Response('<html>502 Bad Gateway</html>', { status: 502 }))).resolves.toBeNull();
  await expect(readApiMessage(Response.json({ message: 'Mesaj boş olamaz.' }))).resolves.toBe('Mesaj boş olamaz.');
});

it('a wait reads in the largest two units and never as zero (M-08)', () => {
  expect([1, 38_000, 60_000, 252_000, 3_600_000, 18_600_000].map(formatWait)).toEqual([
    '1 sn',
    '38 sn',
    '1 dk',
    '4 dk 12 sn',
    '1 sa',
    '5 sa 10 dk',
  ]);
});

it('a panel list that failed is not an empty one, and offers a retry (H-11)', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
  try {
    await expect(readListOrNull('/providers/p1/offers')).resolves.toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
  const markup = renderToStaticMarkup(
    createElement(ListLoadError, { what: 'Teklifleriniz', retryHref: '/providers/me', testId: 'x' }),
  );
  expect(markup).toContain('Teklifleriniz yüklenemedi');
  expect(markup).toContain('href="/providers/me"');
});

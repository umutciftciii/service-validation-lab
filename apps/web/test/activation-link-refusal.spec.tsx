import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ActivateCustomerPage from '../app/activate-customer/page';

/**
 * TT-ACT-001: the page behind an activation link, for every answer the API can
 * give about it. Each has its own words and a way on, and none of them repeats
 * text from the address bar or from the API.
 */

afterEach(() => vi.unstubAllGlobals());

async function pageFor(answer: Response | Error, query: Record<string, string> = { token: 'tok' }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  );
  const markup = renderToStaticMarkup(await ActivateCustomerPage({ searchParams: Promise.resolve(query) }));
  return {
    markup,
    title: markup.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1],
    links: [...markup.matchAll(/<a [^>]*href="([^"]*)"/g)].map((match) => match[1]),
  };
}

const refusal = (code?: string, status = 400) =>
  new Response(JSON.stringify({ message: 'API-METNI', ...(code ? { code } : {}) }), { status });

describe('an activation link that does not open', () => {
  it.each([
    ['ACTIVATION_LINK_INVALID', 'Bağlantı geçersiz', ['/login/aktivasyon', '/login']],
    ['ACTIVATION_LINK_EXPIRED', 'Bağlantının süresi dolmuş', ['/login/aktivasyon', '/login']],
    ['ACTIVATION_LINK_SUPERSEDED', 'Bu bağlantının yerine yenisi oluşturuldu', ['/login/aktivasyon', '/login']],
    ['ACTIVATION_LINK_USED', 'Bağlantı zaten kullanılmış', ['/login', '/sifre-unuttum']],
    ['ACTIVATION_ACCOUNT_ALREADY_ACTIVE', 'Hesabınız zaten etkin', ['/login', '/sifre-unuttum']],
    ['SOMETHING_NEW', 'Bağlantı geçersiz', ['/login/aktivasyon', '/login']],
    ['toString', 'Bağlantı geçersiz', ['/login/aktivasyon', '/login']],
    [undefined, 'Bağlantı geçersiz', ['/login/aktivasyon', '/login']],
  ])('%s reads "%s" and leads on', async (code, title, links) => {
    const page = await pageFor(refusal(code));
    expect(page.title).toBe(title);
    expect(page.links).toEqual(links);
    expect(page.markup).not.toContain('API-METNI');
  });

  it('a link without a token is an invalid link', async () => {
    const page = await pageFor(refusal(), {});
    expect(page.title).toBe('Bağlantı geçersiz');
    expect(page.links[0]).toBe('/login/aktivasyon');
  });

  it.each([
    ['an outage', refusal(undefined, 503)],
    ['a rate limit', refusal(undefined, 429)],
    ['no answer', new Error('ECONNREFUSED')],
  ])('%s says nothing about the link and offers to try again', async (_label, answer) => {
    const page = await pageFor(answer, { token: 'tok', redirectTo: '//evil.example' });
    expect(page.title).toBe('Bağlantı şu anda kontrol edilemiyor');
    expect(page.links).toEqual(['/activate-customer?token=tok']);
  });

  it('shows no text taken from the address', async () => {
    const ok = new Response(
      JSON.stringify({ valid: true, customer: { id: 'c', name: 'Ada', email: null, phone: null }, expiresAt: new Date().toISOString() }),
      { status: 200 },
    );
    const page = await pageFor(ok, { token: 'tok', error: 'submit', errorMessage: 'ENJEKTE' });
    expect(page.markup).toContain('Şifre belirlenemedi. Lütfen tekrar deneyin.');
    expect(page.markup).not.toContain('ENJEKTE');
  });
});

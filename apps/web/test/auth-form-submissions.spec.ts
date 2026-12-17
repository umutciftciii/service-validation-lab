import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The auth form submissions that moved from Server Actions to fixed route
 * handlers (BUG-AUTH-STALE-ACTION-001), checked for the one thing the move
 * could have changed: which screen each API answer sends the browser to, and
 * whether a session cookie is written.
 *
 * `next/headers` is replaced by an in-memory cookie jar, and `fetch` by a
 * scripted API. The route handler itself — origin check, `303`, open-redirect
 * guard — is @taktic/shared's form-post and has its own spec.
 */

const jar = new Map<string, { value: string; options: unknown }>();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)!.value } : undefined),
    set: (name: string, value: string, options: unknown) => jar.set(name, { value, options }),
    delete: (name: string) => jar.delete(name),
    toString: () => [...jar].map(([name, { value }]) => `${name}=${value}`).join('; '),
  }),
  headers: async () => new Headers(),
}));

const { signIn } = await import('../app/login/sign-in');
const { changePassword } = await import('../app/account/change-password');
const { registerCustomer } = await import('../app/register/register');
const { requestPasswordReset } = await import('../app/sifre-unuttum/request-reset');
const { requestActivationResend } = await import('../app/login/aktivasyon/request-activation');
const { submitCustomerActivation } = await import('../app/activate-customer/activate');
const { POST: logout } = await import('../app/logout/route');
const { POST: loginRoute } = await import('../app/login/submit/route');

const SESSION_SET_COOKIE = 'taktic_session=abc123; Path=/; HttpOnly; SameSite=Lax';

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function apiAnswers(...responses: Response[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected API call to ${url}`);
      return next;
    }),
  );
  return calls;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

beforeEach(() => jar.clear());
afterEach(() => vi.unstubAllGlobals());

describe('signIn', () => {
  it('sends a customer to their requests and re-issues the session cookie', async () => {
    const calls = apiAnswers(json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE }));

    await expect(signIn(form({ email: 'a@b.c', password: 'pw', rememberMe: 'true' }))).resolves.toBe(
      '/requests/my',
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: 'a@b.c', password: 'pw', rememberMe: true });
    expect(jar.get('taktic_session')?.value).toBe('abc123');
  });

  it('follows a safe redirectTo and drops an unsafe one', async () => {
    apiAnswers(json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE }));
    await expect(signIn(form({ email: 'a', password: 'b', redirectTo: '/account/profile' }))).resolves.toBe(
      '/account/profile',
    );

    apiAnswers(json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE }));
    await expect(signIn(form({ email: 'a', password: 'b', redirectTo: '//evil.example' }))).resolves.toBe(
      '/requests/my',
    );
  });

  it.each<[number, Record<string, string>, string, string]>([
    [401, { code: 'INVALID_CREDENTIALS' }, '1', 'a wrong password or an unknown e-mail'],
    [403, { code: 'ACCOUNT_INACTIVE', message: 'User is inactive' }, 'inactive', 'a closed account, after its password matched'],
    [403, { message: 'Forbidden' }, '1', 'a refusal without a code'],
    [500, { message: 'nope' }, '1', 'an API failure'],
    [429, { code: 'AUTH_TEMPORARILY_LOCKED' }, 'locked', 'the account lock'],
    [429, { message: 'ThrottlerException: Too Many Requests' }, 'locked', 'the address throttle'],
    [403, { code: 'TURNSTILE_REQUIRED' }, 'verification', 'a missing Turnstile token'],
    [403, { code: 'TURNSTILE_FAILED' }, 'verification', 'a refused Turnstile token'],
    [503, { code: 'TURNSTILE_UNAVAILABLE' }, 'verification-unavailable', 'an unreachable Cloudflare'],
  ])('answers %i %j with error=%s (%s) and writes no cookie', async (status, body, error) => {
    apiAnswers(json(status, body));

    await expect(signIn(form({ email: 'a', password: 'b', redirectTo: '/account/profile' }))).resolves.toBe(
      `/login?error=${error}&redirectTo=%2Faccount%2Fprofile`,
    );
    expect(jar.size).toBe(0);
  });

  it('carries the form’s Turnstile token in the one header the API reads, never in the body', async () => {
    const calls = apiAnswers(json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE }));

    await signIn(form({ email: 'a@b.c', password: 'pw', turnstileToken: ' turnstile-test:login:n1 ' }));

    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get('x-turnstile-token')).toBe('turnstile-test:login:n1');
    expect(String(calls[0]?.init?.body)).not.toContain('turnstile');
  });

  it('sends no token header when the form carried none, so the API answers TURNSTILE_REQUIRED', async () => {
    const calls = apiAnswers(json(403, { code: 'TURNSTILE_REQUIRED' }));

    await expect(signIn(form({ email: 'a@b.c', password: 'pw' }))).resolves.toBe('/login?error=verification');
    expect(new Headers(calls[0]?.init?.headers).has('x-turnstile-token')).toBe(false);
  });
});

/**
 * TT-ACT-001: signing in or activating goes back to the form this browser left
 * half-way — when the API says the draft is this account's, and only then.
 */
describe('returning to a half-way request', () => {
  const DRAFT = { value: 'draft-token', options: {} };
  const signedIn = () => json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE });
  const activated = () => json(201, { success: true }, { 'set-cookie': SESSION_SET_COOKIE });
  const none = () => new Response(null, { status: 204 });
  const marketplace = { formType: 'MARKETPLACE', categorySlug: 'klima-servisi', cardId: null, routerSelections: [] };
  const activation = (fields: Record<string, string> = {}) =>
    form({ token: 'tok', password: 'fixture-new-value-1', passwordConfirm: 'fixture-new-value-1', ...fields });

  it('asks with the draft cookie and the session just issued, and opens that form after sign-in', async () => {
    jar.set('taktic_request_draft', DRAFT);
    const calls = apiAnswers(signedIn(), json(200, marketplace), json(201, { categorySlug: 'klima-servisi' }));

    await expect(signIn(form({ email: 'a', password: 'b' }))).resolves.toBe('/categories/klima-servisi');
    expect(calls[1]?.url).toMatch(/\/request-drafts\/pending$/);
    expect(new Headers(calls[1]?.init?.headers).get('cookie')).toBe('taktic_session=abc123; taktic_request_draft=draft-token');
  });

  it('puts an activation on the current draft, ahead of the destination an older link carries', async () => {
    jar.set('taktic_request_draft', DRAFT);
    apiAnswers(activated(), json(200, marketplace), json(201, { categorySlug: 'klima-servisi' }));
    await expect(submitCustomerActivation(activation({ redirectTo: '/requests/r1/offers' }))).resolves.toBe(
      '/categories/klima-servisi',
    );
  });

  it('opens a routed form on its leaf with its steps, and a vitrin form on its card', async () => {
    jar.set('taktic_request_draft', DRAFT);
    const routerSelections = [{ questionKey: 'tur', optionKey: 'montaj' }];
    const calls = apiAnswers(
      activated(),
      json(200, { ...marketplace, categorySlug: 'klima', routerSelections }),
      json(201, { categorySlug: 'klima-montaji' }),
    );
    const path = new URL(await submitCustomerActivation(activation()), 'http://localhost');
    expect(path.pathname).toBe('/categories/klima-montaji');
    expect(path.searchParams.get('entry')).toBe('klima');
    expect(path.searchParams.get('r')).toBe('[["tur","montaj"]]');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ entryCategorySlug: 'klima', selections: routerSelections });

    apiAnswers(activated(), json(200, { ...marketplace, formType: 'SHOWCASE_LEAD', cardId: 'card-1' }), json(200, {}));
    await expect(submitCustomerActivation(activation())).resolves.toBe('/vitrin/card-1?step=form');
  });

  it('keeps the destination it had without a draft, with a refused one, and when the form is closed', async () => {
    const calls = apiAnswers(activated());
    await expect(submitCustomerActivation(activation({ redirectTo: '/requests/r1/offers' }))).resolves.toBe('/requests/r1/offers');
    expect(calls).toHaveLength(1);

    jar.set('taktic_request_draft', DRAFT);
    apiAnswers(activated(), none());
    await expect(submitCustomerActivation(activation({ redirectTo: '/requests/r1/offers' }))).resolves.toBe('/requests/r1/offers');
    apiAnswers(signedIn(), json(200, marketplace), json(404, {}));
    await expect(signIn(form({ email: 'a', password: 'b' }))).resolves.toBe('/requests/my');
    apiAnswers(signedIn(), json(500, {}));
    await expect(signIn(form({ email: 'a', password: 'b' }))).resolves.toBe('/requests/my');
  });

  it('an explicit destination on the sign-in form still comes first', async () => {
    jar.set('taktic_request_draft', DRAFT);
    const calls = apiAnswers(signedIn());
    await expect(signIn(form({ email: 'a', password: 'b', redirectTo: '/account/profile' }))).resolves.toBe('/account/profile');
    expect(calls).toHaveLength(1);
  });

  it('a refused activation carries no API text in the address', async () => {
    apiAnswers(json(400, { code: 'ACTIVATION_LINK_EXPIRED', message: 'Bağlantının süresi dolmuş.' }));
    await expect(submitCustomerActivation(activation())).resolves.toBe('/activate-customer?error=submit&token=tok');
    expect(jar.size).toBe(0);
  });
});

describe('changePassword', () => {
  it('maps the API rate limit to its own message code', async () => {
    apiAnswers(json(429, { message: 'Too Many Requests' }));

    await expect(
      changePassword(form({ currentPassword: 'fixture-current-value', password: 'fixture-new-value-1', passwordConfirm: 'fixture-new-value-1' })),
    ).resolves.toBe('/account/password?error=throttled');
  });

  it('refuses a mismatch before calling the API', async () => {
    const calls = apiAnswers();

    await expect(
      changePassword(form({ currentPassword: 'fixture-current-value', password: 'fixture-new-value-1', passwordConfirm: 'fixture-new-value-2' })),
    ).resolves.toBe('/account/password?error=mismatch');
    expect(calls).toHaveLength(0);
  });
});

describe('registerCustomer', () => {
  it('turns ACTIVATION_REQUIRED into the activation notice', async () => {
    apiAnswers(json(409, { code: 'ACTIVATION_REQUIRED' }));

    await expect(registerCustomer(form({ name: 'A', email: 'a@b.c', password: 'fixture-new-value-1' }))).resolves.toBe(
      '/register/customer?notice=activation-sent',
    );
    expect(jar.size).toBe(0);
  });

  it('carries the token and maps the security refusals before reading any conflict', async () => {
    const calls = apiAnswers(json(403, { code: 'TURNSTILE_FAILED' }));
    await expect(
      registerCustomer(form({ name: 'A', email: 'a@b.c', password: 'fixture-new-value-1', turnstileToken: 'tok-1' })),
    ).resolves.toBe('/register/customer?error=verification');
    expect(new Headers(calls[0]?.init?.headers).get('x-turnstile-token')).toBe('tok-1');

    apiAnswers(json(429, { message: 'Too Many Requests' }));
    await expect(registerCustomer(form({ name: 'A', email: 'a@b.c', password: 'fixture-new-value-1' }))).resolves.toBe(
      '/register/customer?error=locked',
    );
  });
});

describe('requestPasswordReset', () => {
  it('lands on the same "sent" screen for every answer that concerns the address', async () => {
    for (const response of [json(201, { status: 'accepted' }), json(500, { message: 'x' })]) {
      apiAnswers(response);
      await expect(requestPasswordReset(form({ email: 'a@b.c', turnstileToken: 'tok' }))).resolves.toBe('/sifre-unuttum?sent=1');
    }
  });

  it('says the check failed instead of claiming a mail that was never asked for', async () => {
    const calls = apiAnswers(json(403, { code: 'TURNSTILE_REQUIRED' }));
    await expect(requestPasswordReset(form({ email: 'a@b.c' }))).resolves.toBe('/sifre-unuttum?error=verification');
    expect(new Headers(calls[0]?.init?.headers).has('x-turnstile-token')).toBe(false);

    apiAnswers(json(503, { code: 'TURNSTILE_UNAVAILABLE' }));
    await expect(requestPasswordReset(form({ email: 'a@b.c', turnstileToken: 'tok' }))).resolves.toBe(
      '/sifre-unuttum?error=verification-unavailable',
    );
  });
});

describe('requestActivationResend (TT-ACT-001)', () => {
  it('lands on the same "sent" screen for every answer that concerns the address', async () => {
    for (const response of [json(202, { status: 'accepted' }), json(400, { message: 'x' }), json(500, { message: 'x' })]) {
      const calls = apiAnswers(response);
      await expect(requestActivationResend(form({ email: ' a@b.c ', turnstileToken: 'tok' }))).resolves.toBe(
        '/login/aktivasyon?sent=1',
      );
      expect(calls[0]?.url).toMatch(/\/auth\/activation\/resend$/);
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: 'a@b.c' });
      expect(new Headers(calls[0]?.init?.headers).get('x-turnstile-token')).toBe('tok');
    }
  });

  it('claims "sent" when the API cannot be reached, as the password reset does', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await expect(requestActivationResend(form({ email: 'a@b.c', turnstileToken: 'tok' }))).resolves.toBe(
      '/login/aktivasyon?sent=1',
    );
  });

  it('says the check failed instead of claiming a mail that was never asked for', async () => {
    apiAnswers(json(403, { code: 'TURNSTILE_REQUIRED' }));
    await expect(requestActivationResend(form({ email: 'a@b.c' }))).resolves.toBe('/login/aktivasyon?error=verification');

    apiAnswers(json(429, { message: 'ThrottlerException: Too Many Requests' }));
    await expect(requestActivationResend(form({ email: 'a@b.c', turnstileToken: 'tok' }))).resolves.toBe(
      '/login/aktivasyon?error=locked',
    );
  });

  it('asks the API nothing for an empty address', async () => {
    const calls = apiAnswers();
    await expect(requestActivationResend(form({ email: '   ' }))).resolves.toBe('/login/aktivasyon?sent=1');
    expect(calls).toHaveLength(0);
  });
});

describe('the route handlers', () => {
  it('sign-in answers 303 to the chosen screen with the cookie on the response', async () => {
    apiAnswers(json(200, { id: 'u1', role: 'CUSTOMER' }, { 'set-cookie': SESSION_SET_COOKIE }));

    const response = await loginRoute(
      new Request('http://localhost:3000/login/submit', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: form({ email: 'a', password: 'b' }),
      }),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/requests/my');
  });

  it('sign-out revokes on the API, drops the cookie, and lands on one of two fixed screens', async () => {
    for (const [after, expected] of [
      ['home', '/'],
      ['login', '/login'],
      ['https://evil.example', '/login'],
    ] as const) {
      jar.set('taktic_session', { value: 'abc123', options: {} });
      const calls = apiAnswers(new Response(null, { status: 204 }));

      const response = await logout(
        new Request('http://localhost:3000/logout', {
          method: 'POST',
          headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
          body: form({ after }),
        }),
      );

      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(expected);
      expect(calls[0]?.url).toMatch(/\/auth\/logout$/);
      expect(jar.has('taktic_session')).toBe(false);
    }
  });

  it('sign-out from another origin does nothing at all', async () => {
    jar.set('taktic_session', { value: 'abc123', options: {} });
    const calls = apiAnswers();

    const response = await logout(
      new Request('http://localhost:3000/logout', {
        method: 'POST',
        headers: { origin: 'https://evil.example', host: 'localhost:3000' },
        body: form({}),
      }),
    );

    expect(response.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(jar.has('taktic_session')).toBe(true);
  });
});

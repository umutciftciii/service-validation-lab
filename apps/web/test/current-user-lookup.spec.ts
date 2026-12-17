import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who is signed in, when the API does not answer.
 *
 * "Nobody is signed in" and "I could not find out" are different answers. They
 * used to be the same `null`, so a one-second gap in the API sent a signed-in
 * customer to the login screen, from the middle of their own panel.
 */
vi.mock('next/headers', () => ({
  cookies: async () => ({ toString: () => 'taktic_session=stub' }),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));

const USER = { id: 'u1', role: 'CUSTOMER', name: 'Ayşe', email: 'a@example.test', phone: null, isActive: true };
const refused = () => {
  throw new TypeError('fetch failed');
};
const status = (code: number) => () => new Response('{}', { status: code });
const signedIn = () => Response.json(USER);

let answers: Array<() => Response>;
let calls: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 200 });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  calls = 0;
  vi.stubGlobal('fetch', async (input: string) => {
    expect(new URL(input).pathname).toBe('/auth/me');
    const answer = answers[Math.min(calls, answers.length - 1)]!;
    calls += 1;
    return answer();
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load() {
  return import('../lib/api');
}

describe('getCurrentUser', () => {
  it.each([401, 403])('reads %i as "nobody is signed in", without asking twice', async (code) => {
    answers = [status(code)];
    await expect((await load()).getCurrentUser()).resolves.toBeNull();
    expect(calls).toBe(1);
  });

  it.each([
    ['a refused connection', refused],
    ['502', status(502)],
    ['503', status(503)],
    ['504', status(504)],
  ])('asks once more after %s and returns the user', async (_name, gap) => {
    answers = [gap, signedIn];
    await expect((await load()).getCurrentUser()).resolves.toEqual(USER);
    expect(calls).toBe(2);
  });

  it.each([
    ['a refused connection', refused, 2],
    ['503', status(503), 2],
    ['500', status(500), 1],
    ['429', status(429), 1],
  ])('never answers "nobody" when the API keeps failing with %s', async (_name, gap, expected) => {
    answers = [gap];
    await expect((await load()).getCurrentUser()).rejects.toThrow();
    expect(calls).toBe(expected);
  });
});

describe('getCurrentUserForDisplay', () => {
  it('keeps a public page standing while the API is away', async () => {
    answers = [refused];
    await expect((await load()).getCurrentUserForDisplay()).resolves.toBeNull();
  });
});

describe('a panel page during a gap', () => {
  it('does not send a signed-in customer to the login screen', async () => {
    answers = [refused];
    const page = (await import('../app/requests/my/page')).default;
    await expect(page()).rejects.toThrow('fetch failed');
  });

  it('still sends a signed-out visitor there', async () => {
    answers = [status(401)];
    const page = (await import('../app/requests/my/page')).default;
    await expect(page()).rejects.toThrow('NEXT_REDIRECT /login?redirectTo=/requests/my');
  });
});

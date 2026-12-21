import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canOpenRequestDetail } from '../app/providers/provider-ui';
import { answerText } from '../lib/answer-text';
import { MATCHED_CONTACT_UNAVAILABLE_MESSAGES, providerContactUnavailableMessage } from '../lib/api';

/** The staging acceptance run of 2026-12-21: rules it found missing. */

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'taktic_session' ? { name, value: 'session-1' } : undefined),
    getAll: () => [{ name: 'taktic_session', value: 'session-1' }],
    toString: () => 'taktic_session=session-1',
  }),
  headers: async () => new Headers(),
}));

afterEach(() => vi.unstubAllGlobals());

describe('a contact card that has closed', () => {
  it('says the job is done or the match is over, and "no record" only when that is true', () => {
    const sentence = (offer: Parameters<typeof providerContactUnavailableMessage>[1]) =>
      providerContactUnavailableMessage('not-recorded', offer);
    expect(sentence({ jobCompletedAt: '2026-12-20T10:00:00.000Z' })).toContain('İş tamamlandığı için');
    expect(sentence({ matchOutcome: 'COMPLETED' })).toContain('İş tamamlandığı için');
    expect(sentence({ matchOutcome: 'FAILED' })).toContain('Eşleşme sona erdiği için');
    expect(sentence({ matchOutcome: 'CANCELLED' })).toContain('Eşleşme sona erdiği için');
    expect(sentence({ matchOutcome: 'ACTIVE' })).toBe(MATCHED_CONTACT_UNAVAILABLE_MESSAGES['not-recorded']);
  });
});

describe('the "Talep" link of an offer', () => {
  it('is offered only where the request screen would open', () => {
    const open = { request: { status: 'APPROVED' } };
    expect(canOpenRequestDetail(open)).toBe(true);
    expect(canOpenRequestDetail({ ...open, canOpenRequest: true })).toBe(true);
    expect(canOpenRequestDetail({ ...open, canOpenRequest: false })).toBe(false);
    expect(canOpenRequestDetail({ request: { status: 'MATCHED' }, canOpenRequest: true })).toBe(false);
  });
});

describe('an answer on a screen', () => {
  it('is the words of the option, never its key', () => {
    expect(answerText({ value: 'ariza', displayValue: 'Arıza' })).toBe('Arıza');
    expect(answerText({ value: true })).toBe('Evet');
    expect(answerText({ value: [] })).toBe('-');
  });
});

describe('the message poll', () => {
  it('marks every call it makes as a background read, so it keeps no session alive', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { GET } = await import('../app/api/messages/[threadId]/route');
    await GET(new NextRequest('http://localhost:3000/api/messages/thread-1'), {
      params: Promise.resolve({ threadId: 'thread-1' }),
    });
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(new Headers(init.headers).get('x-taktic-background-read')).toBe('1');
    }
  });
});

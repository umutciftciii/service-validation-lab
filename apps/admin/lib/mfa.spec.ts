import { describe, expect, it } from 'vitest';
import { groupSecret, mfaErrorMessage, mfaErrorOf, resetLabel } from './mfa';

describe('the second sign-in step', () => {
  it('reads each refusal of the API as one sentence', () => {
    expect([422, 400, 429, 409, 500].map(mfaErrorOf)).toEqual(['code', 'code', 'locked', 'changed', 'failed']);
    expect(mfaErrorMessage('locked')).toContain('15 dakika');
    expect(mfaErrorMessage('toString')).toBeNull();
    expect(mfaErrorMessage(undefined)).toBeNull();
  });

  it('groups a key for typing by hand', () => {
    expect(groupSecret('ABCDEFGHIJ')).toBe('ABCD EFGH IJ');
  });

  it('names who reset an authenticator', () => {
    expect(resetLabel({ action: 'RESET_BY_SUPER_ADMIN', byName: 'Deniz' })).toBe('Deniz tarafından');
    expect(resetLabel({ action: 'RESET_ON_HOST', byName: null })).toBe('sunucu üzerinden');
  });
});

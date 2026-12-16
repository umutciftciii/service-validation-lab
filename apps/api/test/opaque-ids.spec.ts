import { describe, expect, it } from 'vitest';
import { withoutRecordIds } from './opaque-ids';

/** The id that failed CI in #185, completed to a full cuid. */
const ID = 'cmvgnkp8c00555abcd1500wxy';

describe('withoutRecordIds', () => {
  it('takes out an id that spells a phone prefix, as a value and inside a link', () => {
    expect(ID).toHaveLength(25);
    const text = withoutRecordIds({ id: ID, url: `https://x.test/provider-reviews/${ID}?tab=1` });
    expect(text).toBe('{"id":"","url":"https://x.test/provider-reviews/?tab=1"}');
  });

  it('keeps everything that is not an id, wherever it sits', () => {
    for (const leak of [
      { id: '05551112233' },
      { providerId: 'Müşteri 1' },
      { url: `https://x.test/${ID}/05551112233` },
      { url: `https://x.test/${ID}?phone=05551112233` },
      { nextCursor: '0555 111 22 33' },
      // One character short, one too many, and glued to other text.
      { id: ID.slice(0, 24) },
      { id: `${ID}0` },
      { comment: `05551112233${ID}` },
    ]) {
      expect(withoutRecordIds(leak), JSON.stringify(leak)).toMatch(/0555|Müşteri /);
    }
  });

  it('reads text as it is and an absent value as empty', () => {
    expect(withoutRecordIds(`{"id":"${ID}"}`)).toBe('{"id":""}');
    expect(withoutRecordIds(undefined)).toBe('');
  });
});

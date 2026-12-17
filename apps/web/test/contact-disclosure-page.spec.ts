import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The page a customer reads and the version the API files against their
 * acceptance are two constants in two packages. U-01 was a wording that no
 * longer matched the behaviour; this keeps at least the version honest.
 */
const page = readFileSync(
  new URL('../app/sozlesmeler/iletisim-paylasimi/page.tsx', import.meta.url),
  'utf8',
);
const config = readFileSync(
  new URL('../../api/src/modules/contact-sharing/contact-sharing.config.ts', import.meta.url),
  'utf8',
);

describe('the built-in disclosure page', () => {
  it('names the version the API records', () => {
    const version = /BUILT_IN_DISCLOSURE_VERSION = '([^']+)'/.exec(config)?.[1];
    expect(version).toBeTruthy();
    expect(page).toContain(`Sürüm: ${version}`);
  });

  it('says the neighbourhood is visible before an offer and the note is not', () => {
    const before = page.split('Teklif öncesinde ne görünür?')[1]!.split('</section>')[0]!;
    expect(before).toContain('ilçesi ve mahallesi');
    expect(before).toMatch(/adres\s+notunuz gösterilmez/);
  });
});

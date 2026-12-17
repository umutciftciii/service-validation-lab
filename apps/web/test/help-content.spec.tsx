import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HelpArticle } from '../app/yardim/help-article';
import { SiteFooter } from '../app/site-footer';
import { customerHelpSections, PACKAGE_REFUND_DAYS, providerHelpSections, type HelpSection } from '../lib/help-content';
import { nextStepsNoteText } from '../lib/request-next-steps';

const API = join(__dirname, '../../api/src/modules');
const policy = { refundWindowHours: 72, autoPublishEnabled: true };
const text = (sections: HelpSection[]) => sections.flatMap((s) => s.items.flatMap((i) => [i.q, ...i.a])).join('\n');

describe('help pages (U-14)', () => {
  it('quote the refund window the platform applies, not a fixed one', () => {
    const provider = text(providerHelpSections(policy));
    expect(provider).toContain('72 saat');
    expect(provider).not.toContain('48 saat');
  });

  it('follow the publish switch', () => {
    expect(text(customerHelpSections(policy))).toContain(nextStepsNoteText(true));
    expect(text(customerHelpSections({ ...policy, autoPublishEnabled: false }))).toContain(nextStepsNoteText(false));
  });

  it('keep the fixed periods equal to the API constants', () => {
    const constant = (file: string, name: string) =>
      Number(readFileSync(join(API, file), 'utf8').match(new RegExp(`export const ${name} = (\\d+)`))?.[1]);

    expect(PACKAGE_REFUND_DAYS).toBe(constant('package-refunds/package-refund-eligibility.ts', 'PACKAGE_REFUND_WINDOW_DAYS'));
    const customer = text(customerHelpSections(policy));
    expect(customer).toContain(`${constant('request-lifecycle/request-lifecycle.constants.ts', 'REQUEST_EXPIRY_DAYS')} gün`);
    expect(customer).toContain(
      `${constant('customer-activation/customer-activation.constants.ts', 'CUSTOMER_ACTIVATION_TOKEN_TTL_HOURS')} saat`,
    );
    expect(customer).toContain(
      `${constant('password-reset/password-reset.constants.ts', 'PASSWORD_RESET_TOKEN_TTL_MINUTES')} dakika`,
    );
  });

  it('give every answer its own address', () => {
    for (const sections of [customerHelpSections(policy), providerHelpSections(policy)]) {
      const ids = sections.flatMap((s) => [s.id, ...s.items.map((i) => `${s.id}-${i.id}`)]);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('end on a way to write without signing in', () => {
    const html = renderToStaticMarkup(
      <HelpArticle title="T" lead="L" sections={customerHelpSections(policy)} other={{ href: '/yardim', label: 'Y' }} />,
    );
    expect(html).toContain('href="/iletisim"');
    expect(html).toContain('id="teklif-gizlilik"');
  });
});

describe('site footer', () => {
  it('links to the help and contact pages', () => {
    const html = renderToStaticMarkup(<SiteFooter />);
    for (const href of ['/yardim/musteri', '/yardim/hizmet-veren', '/iletisim']) expect(html).toContain(`href="${href}"`);
  });
});

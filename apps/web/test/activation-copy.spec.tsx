import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AuthFrame } from '../app/auth-frame';
import ActivationResendPage from '../app/login/aktivasyon/page';

/**
 * TT-ACT-001: no screen says an activation mail was sent.
 *
 * The API answers a request for one the same way whether it left, was held by
 * the cooldown or the daily limit, or failed — on purpose, so nobody learns
 * which addresses are waiting. A screen that claimed "sent" was therefore wrong
 * in three of those four cases.
 */
const APP = join(process.cwd(), 'app');

describe('activation copy', () => {
  it.each([
    'login/aktivasyon/page.tsx',
    'register/customer/page.tsx',
    'request-fields/identity-notice.tsx',
    'requests/success/activation-note.tsx',
  ])('%s claims no mail was sent', (file) => {
    const source = readFileSync(join(APP, file), 'utf8');
    expect(source).not.toMatch(/gönderdik/);
  });

  it('the resend answer says why a new mail may not come, and lets the person ask again', async () => {
    const markup = renderToStaticMarkup(await ActivationResendPage({ searchParams: Promise.resolve({ sent: '1' }) }));
    expect(markup).toContain('yenisi gönderilmeyebilir');
    expect(markup).toContain('href="/login/aktivasyon"');
  });
});

describe('the brand inside an upper-cased label', () => {
  it('is marked to keep its own spelling', () => {
    const markup = renderToStaticMarkup(<AuthFrame tab="login">x</AuthFrame>);
    expect(markup).toContain('<span class="brand-word">TakTick</span> hesabı');
    const css = readFileSync(join(APP, 'globals.css'), 'utf8');
    expect(css).toMatch(/\.brand-word\s*\{\s*text-transform:\s*none/);
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GuestActivationNote } from '../app/requests/success/activation-note';

/**
 * The activation step on the guest receipt after a request is sent
 * (TT-ACT-001, Board rule 3 option A).
 *
 * A guest request opens an account; the receipt says so as a next step and
 * gives the way to a new activation link. It used to send the visitor to the
 * registration form, which answers "already registered" — the dead end of the
 * 2026-12-04 staging incident. The note is prose (`notice-prose`), not the
 * notice box's flex row, so a link inside a sentence never becomes a column;
 * that it wraps as one block at 320px is `e2e/tests/request-success-screen.spec.ts`'s claim.
 *
 * The receipt is the one screen a visitor with no session sees, so the note
 * may not say anything about the request beyond what it tells them to do.
 */

const TEXT =
  'Sonraki adım: hesabınızı etkinleştirin' +
  'Talebinizle birlikte bu iletişim bilgilerine bağlı bir TakTick hesabı açıldı. Talebinizi takip ' +
  'edebilmeniz için e-posta adresinize bir etkinleştirme bağlantısı gönderdik; bağlantıyla şifrenizi belirleyin.' +
  'E-posta birkaç dakika içinde ulaşmazsa gereksiz (spam) klasörünü kontrol edin ya da etkinleştirme ' +
  'bağlantısını yeniden isteyin. Yeni bir hesap açmanıza gerek yok.';

/** Sentences that must never appear on a screen for somebody who is not the owner. */
const CLAIMS = ['yayınlandı', 'yayında', 'ön inceleme', 'onay', 'teklif', 'işletme'];

function textOf(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

describe('the guest activation step', () => {
  const markup = renderToStaticMarkup(createElement(GuestActivationNote));

  it('names the step, says what was opened and what to do', () => {
    expect(textOf(markup)).toBe(textOf(TEXT));
    expect(markup).toContain('data-testid="request-success-activation-title"');
  });

  it('is laid out as prose inside the notice box, not as the box’s flex row', () => {
    const classes = markup.match(/^<div[^>]*class="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];
    expect(classes).toContain('notice');
    expect(classes).toContain('notice-prose');
  });

  it('points at the activation resend page, never at the registration form', () => {
    const links = markup.match(/<a [^>]*>/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toContain('href="/login/aktivasyon"');
    expect(markup).not.toContain('/register/customer');
  });

  it('is announced as status and can be found by its test id', () => {
    expect(markup).toContain('role="status"');
    expect(markup).toContain('data-testid="request-success-activation-note"');
  });

  it('claims nothing about the request, the provider or an offer', () => {
    const text = textOf(markup).toLowerCase();
    for (const claim of CLAIMS) {
      expect(text, `the note must not say "${claim}"`).not.toContain(claim);
    }
  });
});

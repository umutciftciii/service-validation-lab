import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ACTIVATION_RESEND_PATH,
  LoginActivationHint,
  showsActivationHint,
} from '../app/login/activation-hint';

/**
 * TT-ACT-001 rule 2 on the sign-in screen: somebody whose account was opened
 * for a guest request and never activated is told so and offered a new link —
 * without the screen telling anybody which addresses are in that state.
 */

function textOf(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('when the sign-in screen shows the activation hint', () => {
  it('follows the one neutral refusal every wrong password, unknown address and password-less account share', () => {
    // signIn hands back `error=1` for all three alike; the hint cannot tell
    // them apart and does not try.
    expect(showsActivationHint('1')).toBe(true);
  });

  it.each(['locked', 'verification', 'verification-unavailable', 'inactive'])(
    'stays away after the %s refusal, which is about the attempt, not the account',
    (error) => {
      expect(showsActivationHint(error)).toBe(false);
    },
  );

  it('is absent when nothing was refused', () => {
    expect(showsActivationHint(undefined)).toBe(false);
    expect(showsActivationHint('')).toBe(false);
  });
});

describe('the activation hint', () => {
  const markup = renderToStaticMarkup(createElement(LoginActivationHint));

  it('explains why signing in cannot work yet and links to a new activation link', () => {
    expect(textOf(markup)).toBe(
      'Hesabınız talep oluştururken otomatik açıldıysa ve henüz etkinleştirmediyseniz şifreniz yoktur. ' +
        'Etkinleştirme bağlantısını yeniden gönderin.',
    );
    expect(markup).toContain(`href="${ACTIVATION_RESEND_PATH}"`);
    expect(ACTIVATION_RESEND_PATH).toBe('/login/aktivasyon');
  });

  it('is announced as status, reads as prose, and can be found by its test id', () => {
    expect(markup).toContain('role="status"');
    expect(markup).toContain('notice-prose');
    expect(markup).toContain('data-testid="login-activation-hint"');
  });

  it('is conditional, never personal: it names no address and claims no account exists', () => {
    const text = textOf(markup).toLowerCase();
    expect(text).toContain('açıldıysa');
    for (const claim of ['hesabınız bulundu', 'hesabınız var', '@', 'etkinleştirilmemiş hesabınız']) {
      expect(text).not.toContain(claim);
    }
  });
});

import { describe, expect, it } from 'vitest';
import { registerErrorMessage } from '../app/register/error-message';
import { CREDENTIAL_REFUSAL_MESSAGES } from '../lib/turnstile';

/**
 * Every refusal the registration action can hand back, and the one sentence
 * each turns into (TT-ACT-001, a gap the 2026-12-04 staging incident named).
 * The two registration screens share this function, so this is the whole of
 * what either says about a refused registration.
 */
describe('registerErrorMessage', () => {
  it.each(['verification', 'verification-unavailable', 'locked'] as const)(
    'words the %s refusal as the sign-in screen does',
    (code) => {
      expect(registerErrorMessage(code)).toBe(CREDENTIAL_REFUSAL_MESSAGES[code]);
    },
  );

  it('keeps a cross-role conflict apart from an ordinary duplicate', () => {
    expect(registerErrorMessage('role-conflict')).toBe('Bu e-posta başka türde bir hesap için kullanılıyor.');
    expect(registerErrorMessage('role-conflict')).not.toBe(registerErrorMessage('duplicate'));
  });

  it('says an address or number is taken without saying which', () => {
    expect(registerErrorMessage('duplicate')).toBe('Bu e-posta veya telefon numarası zaten bir hesaba kayıtlı; aynı bilgilerle yeni hesap açılamaz.');
  });

  it.each(['invalid', '', 'something-new', 'ACTIVATION_REQUIRED'])(
    'falls back to the neutral sentence for %j',
    (code) => {
      expect(registerErrorMessage(code)).toBe('Bilgileri kontrol edin.');
    },
  );

  it('never names an account holder, a kind of account or a state of one', () => {
    for (const code of ['verification', 'verification-unavailable', 'locked', 'role-conflict', 'duplicate', 'invalid']) {
      const text = registerErrorMessage(code).toLowerCase();
      for (const leak of ['müşteri', 'hizmet veren', 'etkinleştir', 'aktivasyon', 'şifresi yok']) {
        expect(text, `${code} must not say "${leak}"`).not.toContain(leak);
      }
    }
  });
});

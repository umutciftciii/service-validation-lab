/**
 * ADMIN-MFA-001 — the words of the second sign-in step, and the one reading of
 * the API's refusals. Nothing here carries a code or a secret.
 */

export const MFA_ERRORS = {
  code: 'Kod geçersiz, süresi dolmuş ya da daha önce kullanılmış. Yeni kodu girin.',
  locked: 'Çok fazla hatalı kod girildi. 15 dakika sonra yeniden deneyin.',
  changed: 'Bu hesabın doğrulama adımı başka bir pencerede değişti. Aşağıdaki adımla devam edin.',
  failed: 'Kod doğrulanamadı. Lütfen yeniden deneyin.',
} as const;

export type MfaError = keyof typeof MFA_ERRORS;

export function mfaErrorMessage(value: string | undefined): string | null {
  return value && Object.hasOwn(MFA_ERRORS, value) ? MFA_ERRORS[value as MfaError] : null;
}

export function mfaErrorOf(status: number): MfaError {
  if (status === 422 || status === 400) return 'code';
  if (status === 429) return 'locked';
  if (status === 409) return 'changed';
  return 'failed';
}

/** "ABCD EFGH …" — the way authenticator apps accept a key typed by hand. */
export function groupSecret(secret: string): string {
  return secret.replace(/(.{4})(?=.)/g, '$1 ');
}

const RESET_LABELS = {
  RESET_BY_OWNER: 'hesap sahibi tarafından',
  RESET_BY_SUPER_ADMIN: 'süper yönetici tarafından',
  RESET_ON_HOST: 'sunucu üzerinden',
} as const;

export function resetLabel(reset: { action: keyof typeof RESET_LABELS; byName: string | null }): string {
  return reset.action === 'RESET_BY_SUPER_ADMIN' && reset.byName
    ? `${reset.byName} tarafından`
    : RESET_LABELS[reset.action];
}

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomInt } from 'node:crypto';
import { resolveRecipientCryptoConfig } from '../ops-alerts/recipient-crypto.config';

/**
 * ADMIN-MFA-001 — sealing an authenticator secret at rest.
 *
 * The key is derived (HKDF-SHA256, its own label) from the keyring the
 * deployment already holds, OPS_ALERT_RECIPIENT_ENC_KEYS, so no second secret
 * has to be generated, stored and kept in step — and the two uses still never
 * share a key. Each value names the keyring entry it was sealed under and is
 * bound to its owner through the AAD.
 *
 * Retiring a keyring entry therefore also retires authenticators sealed under
 * it. A value is re-sealed under the active entry whenever its owner signs in;
 * docs/security/admin-mfa-001.md says what to check before removing one.
 */

const LABEL = 'taktic:staff-authenticator:v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class StaffAuthenticatorSealError extends Error {
  override name = 'StaffAuthenticatorSealError';
  constructor() {
    super('An authenticator secret could not be opened with the configured keyring.');
  }
}

function derivedKey(keyId: string): Buffer {
  const key = resolveRecipientCryptoConfig().encKeys.get(keyId);
  if (!key) throw new StaffAuthenticatorSealError();
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), LABEL, 32));
}

export function activeSealKeyId(): string {
  return resolveRecipientCryptoConfig().activeKeyId;
}

export function sealKeyIdOf(sealed: string): string {
  return sealed.split('.', 1)[0] ?? '';
}

/** `owner` is what the value belongs to: opening it for anything else fails. */
export function seal(owner: string, plain: string): string {
  const keyId = activeSealKeyId();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', derivedKey(keyId), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(`${LABEL}:${owner}`));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [keyId, nonce.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

export function open(owner: string, sealed: string): string {
  const [keyId = '', nonce = '', body = '', tag = ''] = sealed.split('.');
  const key = derivedKey(keyId);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(`${LABEL}:${owner}`));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    throw new StaffAuthenticatorSealError();
  }
}

export const RECOVERY_CODE_COUNT = 10;
/** No 0/O, 1/I/L, U/V: the codes are written down and typed back. */
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTWXYZ';
const RECOVERY_LENGTH = 12;

/** Twelve characters, about 58 bits: far past guessing under the attempt limit. */
export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    Array.from({ length: RECOVERY_LENGTH }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)])
      .join('')
      .replace(/(.{4})(?=.)/g, '$1-'),
  );
}

/** The code as typed, without its grouping; null when it cannot be one. */
export function normalizeRecoveryCode(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, '');
  return code.length === RECOVERY_LENGTH && [...code].every((char) => RECOVERY_ALPHABET.includes(char)) ? code : null;
}

/** Bound to the account, so a digest says nothing about any other account. */
export function recoveryCodeHash(userId: string, normalized: string): string {
  return createHash('sha256').update(`${LABEL}:recovery:${userId}:${normalized}`).digest('hex');
}

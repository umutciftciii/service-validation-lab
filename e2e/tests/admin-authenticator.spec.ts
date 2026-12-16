import { createHmac } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { Actor, assertNoErrorScreen } from '../src/actors';
import { createAdmin, prisma } from '../src/fixtures';
import { emailEntriesFor } from '../src/outbox';
import { primaryRuntime } from '../src/runtime';
import { confirmThrough } from '../src/confirm-dialog';

/**
 * ADMIN-MFA-001 — the second sign-in step, walked through as a person does:
 * every other spec proves it behind the scenes (Actor.provideSecondFactor).
 */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** What the phone computes (RFC 6238), kept apart from the API's own code. */
function appCode(secret: string, offset = 0): string {
  const bits = [...secret].map((char) => BASE32.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function givePassword(actor: Actor, account: { email: string; password: string }) {
  await actor.gotoAdmin('/login');
  await actor.page.locator('input[name="email"]').fill(account.email);
  await actor.page.locator('input[name="password"]').fill(account.password);
  await actor.page.getByRole('button', { name: 'Giriş Yap' }).click();
  await expect(actor.page).toHaveURL(/\/login\/dogrulama$/);
}

/** Every sign-in without an authenticator mails one code; the newest is this window's. */
async function typeMailedCode(page: Page, email: string) {
  await expect(page.getByRole('heading', { name: 'E-postanızı doğrulayın' })).toBeVisible();
  await expect(page.getByTestId('mfa-secret')).toHaveCount(0);
  const codes = emailEntriesFor(email).filter((entry) => entry.template === 'staff-authenticator-setup');
  await page.getByLabel('E-postadaki kod').fill(codes.at(-1)!.setupCode!);
  await page.getByRole('button', { name: 'Devam Et' }).click();
}

async function setUp(page: Page) {
  await expect(page.getByRole('heading', { name: 'Doğrulama uygulamasını kurun' })).toBeVisible();
  await expect(page.getByTestId('mfa-qr')).toBeVisible();
  const secret = (await page.getByTestId('mfa-secret').textContent())!.replace(/\s/g, '');
  const recoveryCodes = await page.getByTestId('mfa-recovery-codes').locator('code').allTextContents();
  expect(recoveryCodes).toHaveLength(10);
  await page.getByLabel('Kurtarma kodlarını kaydettim').check();
  // The previous half minute's code: the current one stays unused for the next sign-in.
  await page.getByLabel('6 haneli kod').fill(appCode(secret, -1));
  await page.getByRole('button', { name: 'Kurulumu Tamamla' }).click();
  await expect(page).toHaveURL(`${primaryRuntime.adminUrl}/`);
  await assertNoErrorScreen(page);
  return { secret, recoveryCodes };
}

test.describe('the second step of a staff sign-in', () => {
  test('set-up, sign-in with the app, sign-in with a recovery code, starting over', async ({ browser }) => {
    const account = await createAdmin();
    const admin = await Actor.open(browser, 'admin', primaryRuntime);
    const { page } = admin;
    try {
      await givePassword(admin, account);
      // The panel stays shut until the code, whatever address is typed.
      await admin.gotoAdmin('/requests');
      await expect(page).toHaveURL(/\/login/);
      await admin.gotoAdmin('/login/dogrulama');
      await page.getByLabel('E-postadaki kod').fill('0000 0000');
      await page.getByRole('button', { name: 'Devam Et' }).click();
      await expect(page.getByTestId('mfa-error')).toContainText('Kod geçersiz');
      await typeMailedCode(page, account.email);
      await expect(page.getByTestId('mfa-enrol-form')).toBeVisible();
      const shown = await page.getByTestId('mfa-secret').textContent();
      await page.reload();
      expect(await page.getByTestId('mfa-secret').textContent()).toBe(shown);
      const { secret, recoveryCodes } = await setUp(page);
      // Going back does not show the secret again.
      await admin.gotoAdmin('/login/dogrulama');
      await expect(page).toHaveURL(`${primaryRuntime.adminUrl}/`);

      await page.getByRole('button', { name: 'Çıkış' }).click();
      await givePassword(admin, account);
      await expect(page.getByTestId('mfa-verify-form')).toBeVisible();
      await expect(page.getByTestId('mfa-secret')).toHaveCount(0);
      await page.getByLabel('6 haneli kod').fill('000000');
      await page.getByRole('button', { name: 'Doğrula', exact: true }).click();
      await expect(page.getByTestId('mfa-error')).toContainText('Kod geçersiz');
      await page.getByLabel('6 haneli kod').fill(appCode(secret));
      await page.getByRole('button', { name: 'Doğrula', exact: true }).click();
      await expect(page).toHaveURL(`${primaryRuntime.adminUrl}/`);

      await page.getByRole('button', { name: 'Çıkış' }).click();
      await givePassword(admin, account);
      await page.getByText('Telefonum yanımda değil').click();
      await page.getByLabel('Kurtarma kodu').fill(recoveryCodes[0]!.toLowerCase());
      await page.getByRole('button', { name: 'Kurtarma Koduyla Gir' }).click();
      await expect(page).toHaveURL(`${primaryRuntime.adminUrl}/`);

      await page.getByRole('link', { name: 'Hesap güvenliği' }).click();
      await expect(page.getByTestId('recovery-codes-left')).toHaveText('9');
      await page.getByLabel('Uygulamadaki kod ya da bir kurtarma kodu').fill(recoveryCodes[0]!);
      await page.getByRole('button', { name: 'Yeniden kur' }).click();
      await expect(page.getByTestId('mfa-error')).toBeVisible();
      await page.getByLabel('Uygulamadaki kod ya da bir kurtarma kodu').fill(recoveryCodes[1]!);
      await page.getByRole('button', { name: 'Yeniden kur' }).click();
      await expect(page.getByTestId('mfa-notice')).toContainText('kaldırıldı');
      await givePassword(admin, account);
      await typeMailedCode(page, account.email);
      const again = await setUp(page);
      expect(again.secret).not.toBe(secret);
    } finally {
      await admin.close();
    }
  });

  test('a super admin resets a colleague', async ({ browser }) => {
    const account = await createAdmin();
    const boss = await createAdmin();
    const colleague = await Actor.open(browser, 'colleague', primaryRuntime);
    const superAdmin = await Actor.open(browser, 'super-admin', primaryRuntime);
    try {
      await givePassword(colleague, account);
      await typeMailedCode(colleague.page, account.email);
      await setUp(colleague.page);

      await superAdmin.loginToAdmin(boss.email, boss.password);
      const { id } = await prisma().user.findUniqueOrThrow({ where: { email: account.email }, select: { id: true } });
      await superAdmin.gotoAdmin(`/users/${id}`);
      await expect(superAdmin.page.getByTestId('user-authenticator')).toContainText('10 kurtarma kodu kaldı');
      await confirmThrough(superAdmin.page.getByTestId('user-authenticator-reset'), 'Evet, sıfırla');
      await expect(superAdmin.page.getByTestId('role-assignment-ok')).toContainText('sıfırlandı');
      await expect(superAdmin.page.getByTestId('user-authenticator')).toContainText('Kurulu değil');

      await colleague.gotoAdmin('/');
      await expect(colleague.page).toHaveURL(/\/login/);
      await givePassword(colleague, account);
      // The password alone does not get a reset account back to a set-up.
      await expect(colleague.page.getByTestId('mfa-mail-form')).toBeVisible();
    } finally {
      await colleague.close();
      await superAdmin.close();
    }
  });

  test('the website sends a staff account to the panel and signs nobody in', async ({ browser }) => {
    const account = await createAdmin();
    const visitor = await Actor.open(browser, 'visitor', primaryRuntime);
    try {
      await visitor.gotoWeb('/login');
      await visitor.page.locator('input[name="email"]').fill(account.email);
      await visitor.page.locator('input[name="password"]').fill(account.password);
      await visitor.page.getByRole('button', { name: 'Giriş Yap' }).click();
      await expect(visitor.page.getByTestId('login-error')).toContainText('yönetim panelinden');
      expect((await visitor.context.cookies()).some((cookie) => cookie.name === 'taktic_session')).toBe(false);
    } finally {
      await visitor.close();
    }
  });
});

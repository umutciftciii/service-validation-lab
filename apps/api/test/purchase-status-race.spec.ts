import { CreditTransactionType, PackagePurchaseStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CREDIT_LEDGER_INTEGER_MAX } from '../src/common/credit-limits';
import { LemonSqueezyCheckoutAdapter } from '../src/modules/payments/lemon-squeezy.adapter';
import {
  createOfferPackage,
  createProviderProfile,
  createTestApp,
  createUser,
  currentCreditBalance,
  grantCredits,
  loginAs,
  resetDatabase,
  uniqueSuffix,
  type TestContext,
} from './harness';
import {
  LEMON_HOSTED_URL,
  configureLemonSqueezy,
  deliverLemonWebhook,
  lemonOrderPayload,
  restoreLemonEnv,
  snapshotLemonEnv,
} from './lemon-squeezy-fixtures';

/**
 * A-03: a paid purchase is never cancelled, whoever gets there first.
 *
 * The operator's "İptal" and the provider's settlement may arrive in the same
 * moment. Whatever the interleaving, the end state is one of two: PAID with
 * its credit and the operator refused, or closed with no credit at all.
 */
const CREDITS = 25;

let ctx: TestContext;
let originalEnv: Record<string, string | undefined>;
/** Runs while the hosted checkout is being opened; a throw is a failed opening. */
let onOpenCheckout: (() => Promise<void>) | null = null;
let checkoutCalls = 0;

beforeAll(async () => {
  ctx = await createTestApp({
    paymentProvider: new LemonSqueezyCheckoutAdapter(async () => {
      await onOpenCheckout?.();
      checkoutCalls += 1;
      return {
        ok: true,
        status: 201,
        json: async () => ({
          data: { type: 'checkouts', id: `checkout-${checkoutCalls}`, attributes: { url: LEMON_HOSTED_URL } },
        }),
      };
    }),
  });
});

afterAll(async () => {
  await ctx.app.close();
});

beforeEach(async () => {
  await resetDatabase(ctx.prisma);
  ctx.notifications.clear();
  originalEnv = snapshotLemonEnv();
  onOpenCheckout = null;
});

afterEach(() => {
  restoreLemonEnv(originalEnv);
});

async function pendingPurchase() {
  const user = await createUser(ctx.prisma, { role: UserRole.PROVIDER });
  const provider = await createProviderProfile(ctx.prisma, { userId: user.id });
  const cookie = await loginAs(ctx.prisma, user.id);
  const pkg = await createOfferPackage(ctx.prisma, { creditAmount: CREDITS, priceAmount: 49900 });
  configureLemonSqueezy(pkg.slug);
  const open = () =>
    request(ctx.server).post(`/providers/${provider.id}/checkout-sessions`).set('Cookie', cookie).send({ packageId: pkg.id });
  const admin = await createUser(ctx.prisma, { role: UserRole.SUPER_ADMIN });
  return { provider, open, adminCookie: await loginAs(ctx.prisma, admin.id) };
}

async function openedPurchase() {
  const scene = await pendingPurchase();
  const created = await scene.open().expect(201);
  const purchase = await row(created.body.purchase.id as string);
  return {
    ...scene,
    purchase,
    pay: () =>
      deliverLemonWebhook(
        ctx,
        lemonOrderPayload({ reference: purchase.paymentReference!, orderId: `order-${uniqueSuffix()}` }),
      ),
    close: (status: 'CANCELLED' | 'EXPIRED' = 'CANCELLED') =>
      request(ctx.server)
        .patch(`/package-purchases/${purchase.id}/status`)
        .set('Cookie', scene.adminCookie)
        .send({ status }),
  };
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id: string) => ctx.prisma.packagePurchase.findUniqueOrThrow({ where: { id } });
const purchaseCredits = (providerId: string) =>
  ctx.prisma.providerCreditTransaction.count({ where: { providerId, type: CreditTransactionType.PACKAGE_PURCHASE } });

/** Resolves once another connection waits for a lock on `PackagePurchase`. */
async function someoneWaitsForThePurchase() {
  for (let tries = 0; tries < 200; tries += 1) {
    const [{ waiting }] = await ctx.prisma.$queryRaw<[{ waiting: bigint }]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%"PackagePurchase"%'`;
    if (waiting > 0n) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('nobody waited for the purchase row');
}

describe('an operator closing a purchase as it is being paid (A-03)', () => {
  it.each(['CANCELLED', 'EXPIRED'] as const)('a payment that commits first wins over %s', async (status) => {
    const s = await openedPurchase();
    let closing!: Promise<request.Response>;

    // The payment has written PAID and not committed: the operator's request
    // still reads PENDING, then waits for the row. This is the exact moment
    // that used to overwrite the payment.
    await ctx.prisma.$transaction(
      async (tx) => {
        await tx.packagePurchase.update({
          where: { id: s.purchase.id },
          data: { status: PackagePurchaseStatus.PAID, paidAt: new Date() },
        });
        closing = s.close(status).then((response) => response);
        await someoneWaitsForThePurchase();
      },
      { timeout: 15_000 },
    );

    expect((await closing).status).toBe(409);
    expect(await row(s.purchase.id)).toMatchObject({
      status: PackagePurchaseStatus.PAID,
      cancelledAt: null,
      expiredAt: null,
      adminNote: null,
    });
  });

  it('a signed payment and a cancellation at once leave one whole outcome, every round', async () => {
    for (let round = 1; round <= 12; round += 1) {
      const s = await openedPurchase();
      // The operator a little later each round, so both orders are met.
      const [paid, closed] = await Promise.all([s.pay(), later(round * 2 - 2).then(() => s.close())]);
      const where = `round ${round}: webhook ${JSON.stringify(paid.body)}, operator ${closed.status}`;
      const purchase = await row(s.purchase.id);

      expect(paid.status, where).toBe(200);
      if (purchase.status === PackagePurchaseStatus.PAID) {
        expect(closed.status, where).toBe(409);
        expect(purchase.cancelledAt, where).toBeNull();
        expect(await purchaseCredits(s.provider.id), where).toBe(1);
        expect(await currentCreditBalance(ctx.prisma, s.provider.id), where).toBe(CREDITS);
      } else {
        expect(purchase.status, where).toBe(PackagePurchaseStatus.CANCELLED);
        expect(closed.status, where).toBe(200);
        expect(purchase.paidAt, where).toBeNull();
        expect(await purchaseCredits(s.provider.id), where).toBe(0);
        // The refused payment stays on record for an operator to refund.
        expect(
          await ctx.prisma.paymentWebhookEvent.findFirst({ where: { purchaseId: s.purchase.id } }),
          where,
        ).toMatchObject({ detail: 'PURCHASE_NOT_PENDING' });
      }
    }
  });

  it('a captured payment whose credit is held is never left on a closed purchase', async () => {
    for (let round = 1; round <= 8; round += 1) {
      const s = await openedPurchase();
      await grantCredits(ctx.prisma, s.provider.id, CREDIT_LEDGER_INTEGER_MAX - CREDITS + 1);
      // The operator a little later each round, so both orders are met.
      const [paid, closed] = await Promise.all([s.pay(), later(round * 2 - 2).then(() => s.close())]);
      const where = `round ${round}: webhook ${JSON.stringify(paid.body)}, operator ${closed.status}`;
      const purchase = await row(s.purchase.id);
      const hold = await ctx.prisma.packagePurchaseCreditHold.findUnique({ where: { purchaseId: s.purchase.id } });

      expect([200, 409], where).toContain(closed.status);
      expect(purchase.status, where).toBe(
        closed.status === 200 ? PackagePurchaseStatus.CANCELLED : PackagePurchaseStatus.PENDING,
      );
      expect(hold?.status ?? null, where).toBe(closed.status === 200 ? null : 'OPEN');
    }
  });

  it('two operators closing at once: one closes it, the other is told', async () => {
    for (let round = 1; round <= 5; round += 1) {
      const s = await openedPurchase();
      const answers = await Promise.all([s.close('CANCELLED'), s.close('EXPIRED')]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);

      const purchase = await row(s.purchase.id);
      expect(purchase.status).toBe(answers[0].status === 200 ? 'CANCELLED' : 'EXPIRED');
      expect([purchase.cancelledAt, purchase.expiredAt].filter(Boolean)).toHaveLength(1);
    }
  });
});

describe('a checkout that fails to open (A-03)', () => {
  it('marks a pending purchase FAILED, and never one that was paid meanwhile', async () => {
    const failing = await pendingPurchase();
    onOpenCheckout = async () => {
      throw new Error('timeout');
    };
    await failing.open().expect(503);
    expect(await ctx.prisma.packagePurchase.findFirstOrThrow({ where: { providerId: failing.provider.id } })).toMatchObject({
      status: PackagePurchaseStatus.FAILED,
    });

    const paidMeanwhile = await pendingPurchase();
    onOpenCheckout = async () => {
      await ctx.prisma.packagePurchase.updateMany({
        where: { providerId: paidMeanwhile.provider.id },
        data: { status: PackagePurchaseStatus.PAID, paidAt: new Date() },
      });
      throw new Error('timeout');
    };
    await paidMeanwhile.open().expect(503);
    expect(
      await ctx.prisma.packagePurchase.findFirstOrThrow({ where: { providerId: paidMeanwhile.provider.id } }),
    ).toMatchObject({ status: PackagePurchaseStatus.PAID, failedAt: null, paymentFailureCode: null });
  });
});

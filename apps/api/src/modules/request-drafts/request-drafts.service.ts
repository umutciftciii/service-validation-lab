import { ConflictException, HttpException, HttpStatus, Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Prisma, RequestDraftFormType } from '@prisma/client';
import { BackgroundRuns, type BackgroundWorkOwner } from '../../common/background-work';
import { PrismaService } from '../../prisma/prisma.service';
import { RequestIdentityService } from '../auth/request-identity.service';
import { RequestDraftPayload } from './dto/create-request-draft.dto';
import { generateDraftToken, hashDraftToken } from './request-draft.cookie';
import {
  REQUEST_DRAFT_MAX_ACTIVE, REQUEST_DRAFT_MAX_PAYLOAD_BYTES, REQUEST_DRAFT_SWEEP_BATCH,
  REQUEST_DRAFT_SWEEP_INTERVAL_MS, REQUEST_DRAFT_TTL_MS,
} from './request-drafts.constants';

export type DraftKey = { formType: RequestDraftFormType; categorySlug: string; cardId: string | null };

export type CurrentDraft =
  | { kind: 'none' }
  | { kind: 'payload'; payload: RequestDraftPayload }
  | { kind: 'wrong-account' };

/** Where a half-way draft belongs. Never its contents, and never whose it is. */
export type PendingDraft = DraftKey & { routerSelections: NonNullable<RequestDraftPayload['routerSelections']> };

function sameKey(row: DraftKey, key: DraftKey): boolean {
  return row.formType === key.formType && row.categorySlug === key.categorySlug && (row.cardId ?? null) === (key.cardId ?? null);
}

function liveWhere(now: Date) {
  return { consumedAt: null, expiresAt: { gt: now } };
}

@Injectable()
export class RequestDraftsService implements OnModuleDestroy, BackgroundWorkOwner {
  private readonly logger = new Logger(RequestDraftsService.name);
  /** Overridable in tests; the env-derived default otherwise. */
  maxActive = REQUEST_DRAFT_MAX_ACTIVE;
  private lastSweepAt = 0;
  /** The expiry sweep a save schedules and nobody awaits. */
  private readonly background = new BackgroundRuns();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RequestIdentityService) private readonly identity: RequestIdentityService,
  ) {}

  async create(
    input: { key: DraftKey; payload: RequestDraftPayload; identity: { phone: string; email: string }; replace: boolean },
    existingToken: string | null,
  ): Promise<{ token: string; expiresAt: Date }> {
    if (Buffer.byteLength(JSON.stringify(input.payload), 'utf8') > REQUEST_DRAFT_MAX_PAYLOAD_BYTES) {
      throw new HttpException({ statusCode: 400, error: 'Bad Request', code: 'DRAFT_TOO_LARGE', message: 'Taslak çok büyük.' }, HttpStatus.BAD_REQUEST);
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + REQUEST_DRAFT_TTL_MS);

    const classified = await this.identity.classifyNow(input.identity);
    if (classified.status === 'identity-conflict' || classified.status === 'unavailable') {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'DRAFT_NOT_CONTINUABLE', message: 'Bu iletişim bilgileriyle taslak kaydedilemez.' });
    }
    const expectedUserId = classified.matchedCustomerId;

    const existing = existingToken
      ? await this.prisma.requestDraft.findFirst({ where: { tokenHash: hashDraftToken(existingToken), ...liveWhere(now) } })
      : null;

    if (existing && sameKey(existing, input.key)) {
      await this.prisma.requestDraft.update({
        where: { id: existing.id },
        data: { payload: input.payload as Prisma.InputJsonValue, expectedUserId, expiresAt },
      });
      return { token: existingToken as string, expiresAt };
    }

    if (existing && !input.replace) {
      throw new ConflictException({ statusCode: 409, error: 'Conflict', code: 'DRAFT_EXISTS', message: 'Bu tarayıcıda başka bir talep taslağı var.' });
    }

    if (!existing) {
      const active = await this.prisma.requestDraft.count({ where: liveWhere(now) });
      if (active >= this.maxActive) {
        throw new HttpException(
          { statusCode: 503, error: 'Service Unavailable', code: 'DRAFT_STORAGE_BUSY', message: 'Taslak şu anda kaydedilemedi. Birkaç dakika sonra tekrar deneyin.' },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
    }

    const token = generateDraftToken();
    await this.prisma.$transaction(async (tx) => {
      if (existing) {
        // Explicit replace: the old row goes in the same transaction the new one
        // arrives in, so no browser ever references two rows or none.
        await tx.requestDraft.delete({ where: { id: existing.id } });
      }
      await tx.requestDraft.create({
        data: {
          tokenHash: hashDraftToken(token),
          formType: input.key.formType,
          categorySlug: input.key.categorySlug,
          cardId: input.key.cardId,
          payload: input.payload as Prisma.InputJsonValue,
          expectedUserId,
          expiresAt,
        },
      });
    });

    this.sweepSoon();
    return { token, expiresAt };
  }

  async current(token: string | null, key: DraftKey, sessionUserId: string | null): Promise<CurrentDraft> {
    if (!token) return { kind: 'none' };
    const row = await this.prisma.requestDraft.findFirst({ where: { tokenHash: hashDraftToken(token), ...liveWhere(new Date()) } });
    if (!row || !sameKey(row, key)) return { kind: 'none' };

    if (row.expectedUserId === null) {
      // Anonymous drafts stay anonymous: nobody is bound here.
      return { kind: 'payload', payload: row.payload as RequestDraftPayload };
    }
    if (!sessionUserId) return { kind: 'none' };
    if (sessionUserId !== row.expectedUserId) {
      // The row is left exactly as it is: the right account can still open it.
      return { kind: 'wrong-account' };
    }
    if (row.userId !== sessionUserId) {
      await this.prisma.requestDraft.update({ where: { id: row.id }, data: { userId: sessionUserId } });
    }
    return { kind: 'payload', payload: row.payload as RequestDraftPayload };
  }

  /**
   * Which form the signed-in person left half-way in this browser, so signing
   * in or activating can put them back on it (TT-ACT-001). Both halves are
   * required: the browser's own token, and a session for the very account the
   * draft is protected for. An anonymous draft, another account's, an expired
   * or a consumed one answers null. Only what names the form is returned — its
   * key and the routed steps that led to it; the contents are still read by
   * `current`, on the form itself.
   */
  async pending(token: string | null, sessionUserId: string | null): Promise<PendingDraft | null> {
    if (!token || !sessionUserId) return null;
    const row = await this.prisma.requestDraft.findFirst({
      where: { tokenHash: hashDraftToken(token), expectedUserId: sessionUserId, ...liveWhere(new Date()) },
      select: { formType: true, categorySlug: true, cardId: true, payload: true },
    });
    if (!row) return null;
    const { payload, ...key } = row;
    return { ...key, routerSelections: (payload as RequestDraftPayload | null)?.routerSelections ?? [] };
  }

  /**
   * Deletes the draft the cookie names — but only the one the caller could
   * have opened: same key as the form, and either anonymous or protected for
   * the session's own account. Somebody else's protected draft, or a draft
   * for another form, stays exactly as it is. Answers whether a row went.
   */
  async discard(token: string | null, key: DraftKey, sessionUserId: string | null): Promise<boolean> {
    if (!token) return false;
    const result = await this.prisma.requestDraft.deleteMany({
      where: {
        tokenHash: hashDraftToken(token),
        formType: key.formType,
        categorySlug: key.categorySlug,
        cardId: key.cardId,
        OR: [{ expectedUserId: null }, ...(sessionUserId ? [{ expectedUserId: sessionUserId }] : [])],
      },
    });
    return result.count > 0;
  }

  /**
   * Marks the draft the browser carried as used by the request just created,
   * inside that request's own transaction. A draft protected for another
   * account is left untouched and never blocks the request.
   */
  async consumeInTransaction(tx: Prisma.TransactionClient, token: string | null, key: DraftKey, customerId: string | null): Promise<void> {
    if (!token) return;
    const now = new Date();
    const row = await tx.requestDraft.findFirst({ where: { tokenHash: hashDraftToken(token), ...liveWhere(now) } });
    if (!row || !sameKey(row, key)) return;
    if (row.expectedUserId !== null && row.expectedUserId !== customerId) return;
    await tx.requestDraft.update({ where: { id: row.id }, data: { consumedAt: now, userId: customerId } });
  }

  /** Waits for a sweep a save scheduled; on shutdown, and by the test harness before it empties the database. */
  whenIdle(): Promise<void> {
    return this.background.whenIdle();
  }

  async onModuleDestroy(): Promise<void> {
    await this.whenIdle();
  }

  /** After the save's response, on a later turn of the event loop, never awaited by the request. */
  private sweepSoon(): void {
    this.background.start(() =>
      new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => this.sweepExpired())
        .catch((error) => this.logger.warn(`draft sweep failed: ${String(error)}`)),
    );
  }

  /**
   * Bounded, throttled physical cleanup. Expired rows are already logically
   * dead; this only reclaims the storage.
   *
   * The cooldown is set synchronously, before the first `await` — single-
   * flight: two overlapping callers (an opportunistic call from create() and
   * a concurrent one from another request) must not both pass the check and
   * both run the query, even though the very first ever call finds nothing to
   * delete. Locking the window on an empty result is deliberate, not a
   * missed optimisation.
   */
  async sweepExpired(): Promise<number> {
    const now = Date.now();
    if (now - this.lastSweepAt < REQUEST_DRAFT_SWEEP_INTERVAL_MS) return 0;
    this.lastSweepAt = now;
    const victims = await this.prisma.requestDraft.findMany({
      where: { expiresAt: { lt: new Date(now) } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: REQUEST_DRAFT_SWEEP_BATCH,
    });
    if (victims.length === 0) return 0;
    const result = await this.prisma.requestDraft.deleteMany({ where: { id: { in: victims.map((v) => v.id) } } });
    return result.count;
  }
}

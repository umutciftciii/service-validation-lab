import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ContactMessageStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthUser } from '../auth/auth.types';
import { staffActorSelect } from '../auth/embedded-permissions';
import { TransactionalMailService } from '../notifications/transactional-mail.service';
import { CONTACT_MESSAGE_PAGE_DEFAULT_SIZE, CONTACT_MESSAGE_STATUS_CONFLICT_CODE } from './contact-messages.config';
import type { CreateContactMessageDto } from './dto/create-contact-message.dto';
import type { ListContactMessagesDto } from './dto/contact-message-admin.dto';

/**
 * U-09: the contact page a visitor can use without signing in.
 *
 * The answer to a submission is the same whatever address was typed, and the
 * address is never looked up: "an account exists for this e-mail" is not
 * something a stranger may learn here. Nothing is mailed to the visitor either,
 * because the address is unproven and an automatic reply would let anybody
 * have this platform write to a third person.
 */
@Injectable()
export class ContactMessagesService {
  private readonly logger = new Logger(ContactMessagesService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TransactionalMailService) private readonly mail: TransactionalMailService,
  ) {}

  async create(dto: CreateContactMessageDto): Promise<{ received: true }> {
    const message = await this.prisma.contactMessage.create({
      data: { topic: dto.topic, name: dto.name, email: dto.email, body: dto.message },
      select: { id: true },
    });

    // The message is already on the operators' list; a broken transport must
    // not tell the visitor it was lost.
    try {
      await this.mail.sendContactMessageNewForSupport(message.id);
    } catch (error) {
      this.logger.error(
        `Failed to announce contact message ${message.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }

    return { received: true };
  }

  async list(query: ListContactMessagesDto, viewer: AuthUser) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? CONTACT_MESSAGE_PAGE_DEFAULT_SIZE;
    const where: Prisma.ContactMessageWhereInput = query.status ? { status: query.status } : {};

    const [total, items, grouped] = await Promise.all([
      this.prisma.contactMessage.count({ where }),
      this.prisma.contactMessage.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: this.adminSelect(viewer),
      }),
      this.prisma.contactMessage.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);

    const statusCounts: Record<ContactMessageStatus, number> = { NEW: 0, HANDLED: 0 };
    for (const row of grouped) statusCounts[row.status] = row._count._all;

    return { items, total, page, pageSize, hasNextPage: page * pageSize < total, statusCounts };
  }

  /** Closes or reopens a message and records who did it, in one transaction. */
  async changeStatus(id: string, next: ContactMessageStatus, actor: AuthUser) {
    const previous =
      next === ContactMessageStatus.HANDLED ? ContactMessageStatus.NEW : ContactMessageStatus.HANDLED;

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const moved = await tx.contactMessage.updateMany({
        where: { id, status: previous },
        data:
          next === ContactMessageStatus.HANDLED
            ? { status: next, handledAt: now, handledById: actor.id }
            : { status: next, handledAt: null, handledById: null },
      });

      if (moved.count !== 1) {
        const current = await tx.contactMessage.findUnique({ where: { id }, select: { status: true } });
        if (!current) throw new NotFoundException('Contact message not found');
        throw new ConflictException({
          code: CONTACT_MESSAGE_STATUS_CONFLICT_CODE,
          message: 'Contact message already has this status',
        });
      }

      await tx.contactMessageStatusChange.create({
        data: { messageId: id, fromStatus: previous, toStatus: next, actorId: actor.id, createdAt: now },
      });

      return tx.contactMessage.findUniqueOrThrow({ where: { id }, select: this.adminSelect(actor) });
    });
  }

  private adminSelect(viewer: AuthUser) {
    return {
      id: true,
      topic: true,
      name: true,
      email: true,
      body: true,
      status: true,
      createdAt: true,
      handledAt: true,
      handledBy: staffActorSelect(viewer),
    } satisfies Prisma.ContactMessageSelect;
  }
}

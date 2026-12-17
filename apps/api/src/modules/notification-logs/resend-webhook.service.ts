import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { NotificationDeliveryStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { readDeliveryReport, readResendWebhookSecret, type SvixHeaders, verifyResendSignature } from './resend-webhook';

/**
 * Reports arrive in any order. A row moves forward only: "delivered" after a
 * "delayed" is news, "delivered" after a bounce or a complaint is not.
 */
const RANK: Record<NotificationDeliveryStatus, number> = {
  DELAYED: 0,
  DELIVERED: 1,
  FAILED: 2,
  SUPPRESSED: 2,
  BOUNCED: 2,
  COMPLAINED: 3,
};

/**
 * A report can overtake the write of the id it names by a moment, so an
 * unknown id this young is answered with a retry. An older one belongs to
 * another deployment on the same account and is dropped.
 */
const UNMATCHED_RETRY_MS = 2 * 60 * 1000;

@Injectable()
export class ResendWebhookService implements OnModuleInit {
  private readonly logger = new Logger('ResendWebhook');

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** A malformed secret is a configuration error: the process refuses to start. */
  onModuleInit() {
    this.logger.log(`Delivery reports ${readResendWebhookSecret() ? 'accepted' : 'off: RESEND_WEBHOOK_SECRET is not set'}`);
  }

  async handle(rawBody: Buffer | undefined, headers: SvixHeaders, now: Date = new Date()): Promise<{ status: string }> {
    const secret = readResendWebhookSecret();
    if (!secret) throw new NotFoundException();

    const eventId = verifyResendSignature(rawBody, headers, secret, now);
    if (!eventId) {
      this.logger.warn('rejected a delivery report with an invalid or missing signature');
      throw new UnauthorizedException('Invalid webhook signature');
    }

    const report = readDeliveryReport(rawBody as Buffer);
    if (!report) return { status: 'ignored' };

    const log = await this.prisma.notificationLog.findFirst({
      where: { providerMessageId: report.providerMessageId },
      select: { id: true },
    });
    if (!log) {
      if (now.getTime() - report.occurredAt.getTime() < UNMATCHED_RETRY_MS) {
        throw new ServiceUnavailableException('Not recorded yet');
      }
      return { status: 'ignored' };
    }

    const recorded = await this.prisma.$transaction(async (tx) => {
      const event = await tx.notificationDeliveryEvent.createMany({
        data: [
          {
            id: eventId,
            notificationLogId: log.id,
            status: report.status,
            bounceType: report.bounceType,
            occurredAt: report.occurredAt,
          },
        ],
        skipDuplicates: true,
      });
      if (event.count === 0) return false;

      const lower = Object.values(NotificationDeliveryStatus).filter((status) => RANK[status] < RANK[report.status]);
      await tx.notificationLog.updateMany({
        where: { id: log.id, OR: [{ deliveryStatus: null }, { deliveryStatus: { in: lower } }] },
        data: { deliveryStatus: report.status, deliveryStatusAt: report.occurredAt },
      });
      return true;
    });

    return { status: recorded ? 'recorded' : 'duplicate' };
  }
}

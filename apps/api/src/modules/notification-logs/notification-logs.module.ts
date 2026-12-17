import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AuthModule } from '../auth/auth.module';
import { OperationsSettingsModule } from '../operations-settings/operations-settings.module';
import { NotificationDeliveryService } from './notification-delivery.service';
import { NotificationLogController } from './notification-log.controller';
import { NotificationLogService } from './notification-log.service';
import { NotificationRetryService } from './notification-retry.service';
import { OpenRequestNoticeScheduler } from './open-request-notice-scheduler.service';
import { ResendWebhookController } from './resend-webhook.controller';
import { ResendWebhookService } from './resend-webhook.service';
import { NotificationStuckRecoveryService } from './notification-stuck-recovery.service';

/**
 * Kept separate from NotificationsModule on purpose: that module is the sending
 * side — global, transport-bound and depended on by half the application — and
 * this one is the operator's view of it.
 *
 * The dispatcher and the transactional composer are reached through the global
 * module rather than imported, so this module still owns no transport and no
 * template. What it adds is one guarded action over a row that already exists;
 * see NotificationRetryService for why that is not a second sending path —
 * and the recovery job, which settles stuck rows and sends nothing.
 */
@Module({
  imports: [PrismaModule, AuthModule, OperationsSettingsModule],
  controllers: [NotificationLogController, ResendWebhookController],
  // G11-A: the stuck-row recovery lives on the operator's side, beside the
  // retry, because it holds no transport — it only settles rows.
  providers: [
    NotificationLogService,
    NotificationRetryService,
    NotificationStuckRecoveryService,
    NotificationDeliveryService,
    OpenRequestNoticeScheduler,
    ResendWebhookService,
  ],
  exports: [NotificationStuckRecoveryService, NotificationDeliveryService],
})
export class NotificationLogsModule {}

import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AdminPermission } from '@prisma/client';
import { AuditPageQueryDto } from '../../common/admin-audit';
import { AdminAccessGuard } from '../auth/admin-access.guard';
import { CurrentUser } from '../auth/auth.decorators';
import type { AuthUser } from '../auth/auth.types';
import { AuthGuard } from '../auth/auth.guard';
import { PermissionsGuard } from '../auth/permissions.guard';
import { RequiresPermission } from '../auth/permissions.decorator';
import { ListNotificationLogsDto } from './dto/list-notification-logs.dto';
import { RetryNotificationDto } from './dto/retry-notification.dto';
import { NotificationLogService } from './notification-log.service';
import { NotificationRetryService } from './notification-retry.service';

/**
 * NOTIFICATION_LOGS_READ for the two reads, NOTIFICATION_RETRY for the write.
 *
 * The audit trail says who the platform contacted and when, which makes it a
 * privacy surface even though every recipient in it is masked. AuthGuard turns
 * an anonymous call into 401, AdminAccessGuard turns a non-staff caller's into
 * 403, and only staff holding NOTIFICATION_LOGS_READ reach the service.
 *
 * The retry is a separate permission because it is a separate act: reading who
 * was contacted is not the same authority as contacting them again.
 *
 * The reads are the whole of it apart from one deliberate write: the retry,
 * which re-sends a row that already exists. Note what its route does *not*
 * accept — no recipient, no template and no template data, only the id of the
 * row being retried and (G11-A, K1) the operator's reason, which is audited
 * and never reaches a message. Everything the message will say is rebuilt
 * from domain data on the server, so this endpoint cannot be used to mail
 * arbitrary text to an arbitrary address with an admin session.
 */
@Controller('notification-logs')
@UseGuards(AuthGuard, AdminAccessGuard, PermissionsGuard)
export class NotificationLogController {
  constructor(
    @Inject(NotificationLogService) private readonly notificationLogs: NotificationLogService,
    @Inject(NotificationRetryService) private readonly retries: NotificationRetryService,
  ) {}

  @Get()
  @RequiresPermission(AdminPermission.NOTIFICATION_LOGS_READ)
  listNotificationLogs(@Query() query: ListNotificationLogsDto) {
    return this.notificationLogs.listNotificationLogs(query);
  }

  @Get(':id')
  @RequiresPermission(AdminPermission.NOTIFICATION_LOGS_READ)
  getNotificationLog(@Param('id') id: string) {
    return this.notificationLogs.getNotificationLog(id);
  }

  /** G11-A (K1). Who re-sent this row, why, and what came of it. */
  @Get(':id/audit')
  @RequiresPermission(AdminPermission.NOTIFICATION_LOGS_READ)
  getRetryAudit(@Param('id') id: string, @Query() query: AuditPageQueryDto, @CurrentUser() user: AuthUser) {
    return this.retries.retryAudit(id, query, user);
  }

  /**
   * Re-sends one failed, reproducible transactional e-mail.
   *
   * 200 rather than 201: nothing is created — the same audit row is re-used, and
   * the response is that row's current state, whatever the attempt produced.
   * A refused retry answers 400 (this row may never be retried) or 409 (this
   * row is not available right now, because another attempt holds it).
   */
  @Post(':id/retry')
  @RequiresPermission(AdminPermission.NOTIFICATION_RETRY)
  @HttpCode(200)
  retryNotification(@Param('id') id: string, @Body() body: RetryNotificationDto, @CurrentUser() user: AuthUser) {
    return this.retries.retryNotification(id, user, body.reason, {
      acknowledgeUncertain: body.acknowledgeUncertain === true,
    });
  }
}

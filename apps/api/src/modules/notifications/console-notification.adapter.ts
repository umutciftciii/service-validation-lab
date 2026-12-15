import { Injectable, Logger } from '@nestjs/common';
import { RECIPIENT_HIDDEN_LABEL, maskEmail } from './mask';
import {
  canonicalMessageDigest,
  NotificationMessage,
  NotificationPort,
  NotificationSendResult,
  NotificationSubmitGate,
} from './notification.port';

/**
 * Development adapter: nothing leaves the process, the message is written to the
 * application log so a developer can complete the flow locally.
 *
 * The action URL embeds a single-use activation token, so it is only printed
 * outside production. In production this adapter refuses to print it and warns
 * that no real transport is configured — that is the signal to wire a provider.
 */
@Injectable()
export class ConsoleNotificationAdapter extends NotificationPort {
  override readonly usesSubmitGate = true;
  private readonly logger = new Logger('Notification');

  async send(message: NotificationMessage, gate?: NotificationSubmitGate): Promise<NotificationSendResult> {
    // G11-A: the same pre-send gate the delivering transport passes, so
    // development exercises the dispatcher's real path.
    await gate?.(canonicalMessageDigest(message));
    const hidden = message.recipientLogPolicy === 'hidden';
    const recipient = hidden ? RECIPIENT_HIDDEN_LABEL : maskEmail(message.to);

    if (process.env.NODE_ENV === 'production') {
      this.logger.warn(
        `[${message.template}] not delivered to ${recipient}: no notification transport is configured.`,
      );
      return { providerMessageId: null };
    }

    const lines = [
      '',
      '──────────── NOTIFICATION (dev console adapter) ────────────',
      `template : ${message.template}`,
      ...(hidden ? [] : [`to       : ${message.to}`]),
      `subject  : ${message.subject}`,
    ];

    for (const [key, value] of Object.entries(message.data ?? {})) {
      if (value) {
        lines.push(`${key.padEnd(9)}: ${value}`);
      }
    }

    if (message.actionUrl) {
      lines.push(`url      : ${message.actionUrl}`);
    }

    lines.push('────────────────────────────────────────────────────────────');

    this.logger.log(lines.join('\n'));

    // Nothing left the process, so there is no provider-side id to report.
    return { providerMessageId: null };
  }
}

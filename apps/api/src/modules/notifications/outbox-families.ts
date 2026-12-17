import type { RecordedJobKey } from '../operations-settings/scheduler-jobs';
import { CRITICAL_MAIL_TEMPLATES } from './critical-mail-outbox.service';
import { PACKAGE_REFUND_NOTIFICATION_TEMPLATES } from './package-refund-notification-outbox.service';
import { REQUEST_CANCELLATION_NOTIFICATION_TEMPLATES } from './request-cancellation-outbox.service';
import { REQUEST_EXPIRED_TEMPLATES } from './request-expiry-outbox.service';
import { REQUEST_PUBLISH_TEMPLATES } from './request-publish-outbox.service';
import { REVIEW_INVITATION_TEMPLATES } from './review-invitation-outbox.service';
import { SERVICE_ISSUE_NOTIFICATION_TEMPLATES } from './service-issue-outbox.service';
import { SHOWCASE_ALLOWANCE_VOID_TEMPLATES } from './showcase-allowance-void-outbox.service';
import { SHOWCASE_LIFECYCLE_TEMPLATES } from './showcase-lifecycle-outbox.service';
import { UNREAD_MESSAGE_TEMPLATES } from './unread-message-notice.service';
import type { TransactionalEmailTemplate } from './templates/transactional-templates';

/**
 * G11-A. Every intent outbox, grouped by the scheduled job whose tick sweeps it.
 *
 * The one list that answers two questions which must agree: which templates
 * are delivered through an outbox (and so are re-claimed by a sweep rather
 * than settled by the recovery job), and what a family's real processing
 * period is (its sweeping job's cron) when judging whether an intent is late.
 *
 * Adding an outbox means adding its templates here; a spec fails otherwise.
 */
export const OUTBOX_FAMILIES = [
  {
    // MAIL-RELIABILITY-001: delivered after the commit, and by the always-on
    // delivery job when that did not happen. The job sweeps the families below
    // too; they stay judged by the job they have always ridden on.
    job: 'notification-delivery',
    // N-01: the same job writes the unread-message notices and sends them.
    templates: [...CRITICAL_MAIL_TEMPLATES, ...UNREAD_MESSAGE_TEMPLATES],
  },
  {
    // The request lifecycle tick sweeps the publish, review, refund,
    // cancellation, service-issue and allowance-void outboxes after the expiry
    // run, and the expiry run delivers its own notices.
    job: 'request-expiry',
    templates: [
      ...REQUEST_EXPIRED_TEMPLATES,
      ...REQUEST_PUBLISH_TEMPLATES,
      ...REVIEW_INVITATION_TEMPLATES,
      ...PACKAGE_REFUND_NOTIFICATION_TEMPLATES,
      ...REQUEST_CANCELLATION_NOTIFICATION_TEMPLATES,
      ...SERVICE_ISSUE_NOTIFICATION_TEMPLATES,
      ...SHOWCASE_ALLOWANCE_VOID_TEMPLATES,
    ],
  },
  {
    // The vitrin run's clock notices ride the placement expiry job, which runs
    // twice a day by default.
    job: 'showcase-placement-expiry',
    templates: [...SHOWCASE_LIFECYCLE_TEMPLATES],
  },
] as const satisfies readonly { job: RecordedJobKey; templates: readonly TransactionalEmailTemplate[] }[];

export type OutboxFamily = (typeof OUTBOX_FAMILIES)[number];

/** Every template that is delivered through an intent outbox. */
export const OUTBOX_TEMPLATES: readonly TransactionalEmailTemplate[] = OUTBOX_FAMILIES.flatMap(
  (family) => family.templates,
);

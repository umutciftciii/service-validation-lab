import { validateCronExpression } from 'cron';
import { type RecordedJobKey, SCHEDULER_JOB_KEYS, SchedulerJobKey } from '../modules/operations-settings/scheduler-jobs';

/**
 * When each background job wakes up.
 *
 * The split this module exists to hold: **when a job ticks is deployment
 * configuration; whether it does anything is an operations setting.** The
 * second half moved to the database and to a super admin's screen. This half
 * did not, and must not — a cron expression decides load, and an operator who
 * can retype one from a browser can turn an hourly pass into a per-minute one
 * against a live database. It stays where a deploy puts it.
 *
 * Gathered here rather than one reader per scheduler file because the admin
 * screen shows all four, read-only, next to the switch it does control. Three
 * copies of "read an env var, validate it, fall back" were already three
 * slightly different copies: one threw on a bad value, one silently used its
 * default. They behave the same way now, and it is the strict one that won —
 * see {@link readCron}.
 *
 * Read on every call rather than cached at import, like every other
 * configuration switch in this codebase, so a test sees the environment it has.
 * The `@Cron()` decorators are the one exception by construction: a decorator
 * needs its expression before any instance exists, so the four scheduler files
 * evaluate theirs at import time. That is also what turns a malformed
 * expression into a boot failure rather than a job quietly running on a
 * schedule nobody chose.
 */

/** One job's environment variable and the schedule it falls back to. */
type CronConfig = { variable: string; fallback: string };

export const SCHEDULER_CRON_CONFIG = {
  'entitlement-renewal': { variable: 'ENTITLEMENT_RENEWAL_CRON', fallback: '*/15 * * * *' },
  'unviewed-offer-refund': { variable: 'UNVIEWED_OFFER_REFUND_CRON', fallback: '0 * * * *' },
  'request-expiry': { variable: 'REQUEST_EXPIRY_SCHEDULER_CRON', fallback: '15 * * * *' },
  'request-reminder': { variable: 'REQUEST_REMINDER_SCHEDULER_CRON', fallback: '45 * * * *' },
  // Every five minutes, and deliberately the tightest schedule of the six. An
  // urgent lead promises an answer in three hours; a sweeper that woke hourly
  // could add most of an hour to a deadline the customer was shown to the
  // minute, and "we told you three hours and asked you at four" is not a
  // promise kept.
  'showcase-lead-sla': { variable: 'SHOWCASE_LEAD_SLA_CRON', fallback: '*/5 * * * *' },
  // Twice a day is plenty: nothing depends on this having run, because every
  // publish path checks the window itself.
  'showcase-placement-expiry': {
    variable: 'SHOWCASE_PLACEMENT_EXPIRY_CRON',
    fallback: '20 3,15 * * *',
  },
} as const satisfies Record<SchedulerJobKey, CronConfig>;

/**
 * The campaign evaluation worker's tick (CMP-002 S2B2 rev. 2). Not in
 * SCHEDULER_JOB_KEYS on purpose: it has no operations switch of its own —
 * whether it does anything is the campaign engine switch, read on every
 * tick, and the worker is a no-op while that is off. Every minute by default,
 * because a due event is a provider waiting for a promotion they earned.
 */
export const CAMPAIGN_EVALUATION_RETRY_CRON = { variable: 'CAMPAIGN_EVALUATION_RETRY_CRON', fallback: '*/1 * * * *' } as const;

export function readCampaignEvaluationCron(): string {
  return readCron(CAMPAIGN_EVALUATION_RETRY_CRON.variable, CAMPAIGN_EVALUATION_RETRY_CRON.fallback);
}

/**
 * SEO-004: the 404-suggestion retention sweep. Daily, early morning; nothing
 * depends on the hour, and an hourly pass would only ever find what the daily
 * one already removed.
 */
export const SEO_NOT_FOUND_RETENTION_CRON = { variable: 'SEO_NOT_FOUND_RETENTION_CRON', fallback: '40 4 * * *' } as const;

export function readSeoNotFoundRetentionCron(): string {
  return readCron(SEO_NOT_FOUND_RETENTION_CRON.variable, SEO_NOT_FOUND_RETENTION_CRON.fallback);
}

/**
 * G11-A (K4): the stuck-notification recovery. Every five minutes by default —
 * it settles PENDING rows whose attempt stopped mid-way and never sends
 * anything itself, so running it often costs a cheap indexed read.
 */
export const NOTIFICATION_STUCK_RECOVERY_CRON = {
  variable: 'NOTIFICATION_STUCK_RECOVERY_CRON',
  fallback: '*/5 * * * *',
} as const;

export function readNotificationStuckRecoveryCron(): string {
  return readCron(NOTIFICATION_STUCK_RECOVERY_CRON.variable, NOTIFICATION_STUCK_RECOVERY_CRON.fallback);
}

/**
 * MAIL-RELIABILITY-001: sends the intents still owed and repeats the failures
 * that pass on their own. Every five minutes by default; a pass with nothing
 * owed is two indexed reads.
 */
export const NOTIFICATION_DELIVERY_CRON = {
  variable: 'NOTIFICATION_DELIVERY_CRON',
  fallback: '*/5 * * * *',
} as const;

export function readNotificationDeliveryCron(): string {
  return readCron(NOTIFICATION_DELIVERY_CRON.variable, NOTIFICATION_DELIVERY_CRON.fallback);
}

/**
 * N-03: open requests for businesses that became eligible later. Hourly; the
 * job itself does nothing at night (Istanbul), so nobody is mailed at 03:00.
 */
export const OPEN_REQUEST_NOTICE_CRON = {
  variable: 'OPEN_REQUEST_NOTICE_CRON',
  fallback: '35 * * * *',
} as const;

export function readOpenRequestNoticeCron(): string {
  return readCron(OPEN_REQUEST_NOTICE_CRON.variable, OPEN_REQUEST_NOTICE_CRON.fallback);
}

/** The expression of any recorded job, switchable or always on. */
export function readRecordedJobCron(job: RecordedJobKey): string {
  if (job === 'seo-not-found-retention') return readSeoNotFoundRetentionCron();
  if (job === 'notification-stuck-recovery') return readNotificationStuckRecoveryCron();
  if (job === 'notification-delivery') return readNotificationDeliveryCron();
  if (job === 'open-request-notice') return readOpenRequestNoticeCron();
  return readSchedulerCron(job);
}

export function readSchedulerCron(job: SchedulerJobKey): string {
  const { variable, fallback } = SCHEDULER_CRON_CONFIG[job];
  return readCron(variable, fallback);
}

/** Every job's expression, for the admin screen's read-only column. */
export function readSchedulerCrons(): Record<SchedulerJobKey, string> {
  return Object.fromEntries(
    SCHEDULER_JOB_KEYS.map((job) => [job, readSchedulerCron(job)]),
  ) as Record<SchedulerJobKey, string>;
}

/**
 * An unreadable cron expression is a configuration error, not a reason to fall
 * back: a job silently running on a default schedule the operator never chose
 * is worse than a boot that refuses to start.
 *
 * The value itself is never echoed. These expressions are read at import time,
 * so the message surfaces in a boot log; naming the variable is what an
 * operator needs, and quoting whatever was actually in it is how a pasted
 * secret ends up in a log line.
 */
export function readCron(variable: string, fallback: string): string {
  const raw = process.env[variable]?.trim();
  if (raw === undefined || raw === '') {
    return fallback;
  }

  if (!validateCronExpression(raw).valid) {
    throw new Error(
      `${variable} is not a valid cron expression. The value itself is deliberately not shown.`,
    );
  }

  return raw;
}

/**
 * OBS-ALERT-001: the operations alert evaluator. Every five minutes: a failed
 * or late job is known within one tick of the health screen showing it, and a
 * tick costs a handful of index probes (ops-alert-evaluator.service.ts).
 */
export const OPS_ALERT_CRON = { variable: 'OPS_ALERT_CRON', fallback: '*/5 * * * *' } as const;

export function readOpsAlertCron(): string {
  return readCron(OPS_ALERT_CRON.variable, OPS_ALERT_CRON.fallback);
}

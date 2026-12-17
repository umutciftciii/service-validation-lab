import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { readOpenRequestNoticeCron } from '../../common/scheduler-cron';
import { OpenRequestNotices } from '../notifications/open-request-notice.service';
import { RequestPublishOutbox } from '../notifications/request-publish-outbox.service';
import { SchedulerRunRegistry } from '../operations-settings/scheduler-run-registry.service';

/** Istanbul hours in which these messages may go out (09:00–20:59). */
const FIRST_HOUR = 9;
const LAST_HOUR = 20;

const istanbulHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', hourCycle: 'h23' });

/**
 * N-03 — runs {@link OpenRequestNotices} and hands what it wrote to the publish
 * outbox, which composes and sends it like any other "new request" message. A
 * night run is recorded and does nothing, so the job never reads as overdue.
 */
@Injectable()
export class OpenRequestNoticeScheduler {
  private readonly logger = new Logger('OpenRequestNotice');
  private running = false;

  constructor(
    @Inject(OpenRequestNotices) private readonly notices: OpenRequestNotices,
    @Inject(RequestPublishOutbox) private readonly outbox: RequestPublishOutbox,
    @Inject(SchedulerRunRegistry) private readonly runs: SchedulerRunRegistry,
  ) {}

  @Cron(readOpenRequestNoticeCron(), { name: 'open-request-notice' })
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch {
      // Recorded and logged by run(); the next tick tries again.
    } finally {
      this.running = false;
    }
  }

  async run(now: Date = new Date()): Promise<{ enqueued: number; deferred: number }> {
    const run = await this.runs.start('open-request-notice');
    try {
      const hour = Number(istanbulHour.format(now));
      if (hour < FIRST_HOUR || hour > LAST_HOUR) {
        await run.succeed('enqueued=0 deferred=0 night=true');
        return { enqueued: 0, deferred: 0 };
      }
      const result = await this.notices.enqueueMissing(now);
      await run.succeed(`enqueued=${result.enqueued} deferred=${result.deferred}`);
      if (result.enqueued > 0) this.outbox.deliverSoon();
      return result;
    } catch (error) {
      this.logger.error(`Open request notice failed (${error instanceof Error ? error.name : 'UnknownError'})`);
      await run.fail(error);
      throw error;
    }
  }
}

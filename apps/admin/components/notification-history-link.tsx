import Link from 'next/link';
import { apiFetch, type NotificationLogResponse } from '../lib/api';

type Subject = { userId: string } | { providerId: string } | { requestId: string };

/**
 * F5 — the way from a customer, a business, a request or a support ticket to
 * the messages sent about it. Drawn only for NOTIFICATION_LOGS_READ, by the
 * screen. When the e-mail provider reported that some never arrived (F4), a
 * second link says how many and opens exactly those.
 */
export async function NotificationHistoryLink({ subject }: { subject: Subject }) {
  const query = new URLSearchParams(subject).toString();
  // The count is a hint beside the link; failing to read it must not take the
  // whole screen down.
  const undelivered = await apiFetch<NotificationLogResponse>(
    `/notification-logs?${query}&delivery=UNDELIVERED&pageSize=1`,
  ).then(
    (response) => response.total,
    () => 0,
  );

  return (
    <>
      <Link className="btn btn-ghost btn-sm" href={`/notifications?${query}`} data-testid="notification-history-link">
        Bildirim geçmişi
      </Link>
      {undelivered > 0 ? (
        <Link
          className="badge badge-bad"
          href={`/notifications?${query}&delivery=UNDELIVERED`}
          data-testid="notification-undelivered-link"
        >
          {undelivered} e-posta ulaşmadı
        </Link>
      ) : null}
    </>
  );
}

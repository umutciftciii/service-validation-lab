import Link from 'next/link';
import { apiFetch, formatDateTime, requireAdmin } from '../../../lib/api';
import { DataTable, type DataColumn } from '../../../components/data-table';
import { EmptyState } from '../../../components/empty-state';
import { FilterBar, FilterField } from '../../../components/filter-bar';
import { PageHeader } from '../../../components/page-header';
import { Pagination } from '../../../components/pagination';
import { SavedViewTabs, type TabItem } from '../../../components/tabs';
import { buildHref, parsePage, type QueryParams } from '../../../lib/list-query';
import { formatCount } from '../../../lib/pagination';
import {
  formatAge,
  normalizeUnansweredPriority,
  normalizeUnansweredState,
  NOTIFICATION_OUTCOME_LABELS,
  PRIORITY_BADGE,
  priorityFilterLabel,
  priorityLabel,
  REACH_STATE_BADGE,
  REACH_STATE_LABELS,
  requestAvailableLogsHref,
  UNANSWERED_PRIORITIES,
  UNANSWERED_QUEUE_PATH,
  UNANSWERED_STATES,
  type UnansweredQueue,
  type UnansweredQueueItem,
} from '../../../lib/request-reach';

/**
 * G-10 PR-B — "Teklifsiz talepler": live marketplace requests with no offer
 * the customer can see in their current round, oldest first, each read by the
 * same reach the customer's own screen uses. Read-only: no button here
 * notifies, invites or assigns anybody (that is PR-C, not built).
 *
 * REQUESTS_READ opens it. The mail counts and the link to the notification
 * log need NOTIFICATION_LOGS_READ; without it the column is not drawn and the
 * API does not send the numbers.
 */

const PAGE_SIZE = 25;

const SCREEN_INFO =
  'Yayında olup mevcut turunda müşterinin görebildiği teklif bulunmayan talepler, en eski yayın başta. Durum, müşterinin talep sayfasındaki ile aynı kuralla hesaplanır. 24/72 saat eşikleri yalnız operasyon önceliği içindir; müşteriye gösterilmez. “Gönderildi” e-posta sağlayıcısının kabulüdür, teslim ya da okunma kanıtı değildir.';

type PageProps = { searchParams: Promise<Record<string, string | undefined>> };

export default async function UnansweredRequestsPage({ searchParams }: PageProps) {
  const { can } = await requireAdmin('REQUESTS_READ');
  const canReadNotifications = can('NOTIFICATION_LOGS_READ');

  const params = await searchParams;
  const state = normalizeUnansweredState(params.state);
  const priority = normalizeUnansweredPriority(params.priority);
  const page = parsePage(params.page);

  const apiQuery = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (state) apiQuery.set('state', state);
  if (priority) apiQuery.set('priority', priority);
  const queue = await apiFetch<UnansweredQueue>(`/admin/service-requests/unanswered?${apiQuery.toString()}`);

  const filterParams: QueryParams = { state, priority };
  const hasFilters = Boolean(state || priority);
  const allCount = UNANSWERED_STATES.reduce((sum, key) => sum + queue.summary.byState[key], 0);
  // Every tab's number is the scan's own count — known for all of them at once.
  const views: TabItem[] = [
    { key: '', label: 'Tümü', count: allCount, testId: 'unanswered-view-all' },
    ...UNANSWERED_STATES.map((key) => ({
      key,
      label: REACH_STATE_LABELS[key],
      count: queue.summary.byState[key],
      testId: `unanswered-view-${key.toLowerCase()}`,
    })),
  ];

  const columns: DataColumn[] = [
    { key: 'request', label: 'Talep' },
    { key: 'age', label: 'Yayında' },
    { key: 'state', label: 'Ulaşım durumu' },
    { key: 'eligible', label: 'Uygun hizmet veren', align: 'end' },
    ...(canReadNotifications ? [{ key: 'notifications', label: 'Yeni talep e-postaları' }] : []),
    { key: 'expires', label: 'Süre sonu' },
    { key: 'actions', label: 'Bağlantılar', srOnly: true },
  ];

  const summary =
    queue.total === 0
      ? hasFilters
        ? 'Filtreye uyan talep yok'
        : 'Teklifsiz yayında talep yok'
      : `${hasFilters ? 'Filtreye uyan ' : ''}${formatCount(queue.total)} talep · en eski yayın önce`;

  return (
    <main className="unanswered-page" data-testid="unanswered-page">
      <PageHeader
        title="Teklifsiz talepler"
        subtitle={summary}
        info={SCREEN_INFO}
        breadcrumbs={[{ label: 'Talepler', href: '/requests' }, { label: 'Teklifsiz talepler' }]}
      />

      {queue.scan.truncated ? (
        <div className="notice notice-warning" role="status" data-testid="unanswered-truncated">
          Yayında {formatCount(queue.scan.candidates)} teklifsiz talep var; en eski {formatCount(queue.scan.cap)} tanesi
          değerlendirildi. Sayılar bu kümeye aittir.
        </div>
      ) : null}

      <SavedViewTabs
        label="Ulaşım durumu görünümleri"
        items={views}
        active={state}
        path={UNANSWERED_QUEUE_PATH}
        params={filterParams}
        param="state"
        testId="unanswered-views"
      />

      <FilterBar
        key={buildHref(UNANSWERED_QUEUE_PATH, filterParams)}
        action={UNANSWERED_QUEUE_PATH}
        clearHref={hasFilters ? UNANSWERED_QUEUE_PATH : null}
        label="Teklifsiz talep filtreleri"
        testId="unanswered-filters"
      >
        {state ? <input type="hidden" name="state" value={state} /> : null}
        <FilterField label="Öncelik" htmlFor="unanswered-priority">
          <select id="unanswered-priority" name="priority" defaultValue={priority}>
            <option value="">Tümü</option>
            <option value="AT_LEAST_24H">{priorityFilterLabel('AT_LEAST_24H', queue.thresholds)}</option>
            {UNANSWERED_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {priorityLabel(value, queue.thresholds)} ({formatCount(queue.summary.byPriority[value])})
              </option>
            ))}
          </select>
        </FilterField>
      </FilterBar>

      <div className="data-list-card">
        {queue.items.length === 0 ? (
          <EmptyState
            title={hasFilters ? 'Filtreye uyan teklifsiz talep yok.' : 'Teklifsiz yayında talep yok.'}
            description={
              hasFilters
                ? 'Filtreleri değiştirebilir veya temizleyebilirsiniz.'
                : 'Yayındaki her talebin mevcut turunda en az bir görünür teklif var.'
            }
            action={
              hasFilters ? (
                <Link className="btn btn-secondary btn-sm" href={UNANSWERED_QUEUE_PATH}>
                  Filtreleri temizle
                </Link>
              ) : null
            }
          />
        ) : (
          <DataTable caption="Teklifsiz talepler" columns={columns} minWidth={960} testId="unanswered-table">
            {queue.items.map((item) => (
              <UnansweredRow
                key={item.id}
                item={item}
                thresholds={queue.thresholds}
                canReadNotifications={canReadNotifications}
              />
            ))}
          </DataTable>
        )}
        {queue.total > 0 ? (
          <Pagination
            path={UNANSWERED_QUEUE_PATH}
            params={filterParams}
            page={queue.page}
            pageSize={queue.pageSize}
            total={queue.total}
            hasNextPage={queue.hasNextPage}
            summaryTestId="unanswered-count"
          />
        ) : null}
      </div>
    </main>
  );
}

function UnansweredRow({
  item,
  thresholds,
  canReadNotifications,
}: {
  item: UnansweredQueueItem;
  thresholds: UnansweredQueue['thresholds'];
  canReadNotifications: boolean;
}) {
  const ref = item.requestNumber ?? `#${item.id.slice(-8)}`;
  const location = item.deliveryMode === 'REMOTE' ? 'Uzaktan' : `${item.district}, ${item.city}`;

  return (
    <tr data-testid="unanswered-row" data-request-id={item.id} data-state={item.state} data-priority={item.priority}>
      <td>
        <div className="cell-stack">
          <code className="display-number">{ref}</code>
          <span className="cell-muted">
            {item.category.name} · {location}
            {item.roundNumber > 1 ? ` · Tur ${item.roundNumber}` : ''}
          </span>
        </div>
      </td>
      <td>
        <div className="cell-stack">
          <span>{formatAge(item.ageHours)}</span>
          <span className={PRIORITY_BADGE[item.priority]}>{priorityLabel(item.priority, thresholds)}</span>
        </div>
      </td>
      <td>
        <span className={REACH_STATE_BADGE[item.state]} data-testid="unanswered-state">
          {REACH_STATE_LABELS[item.state]}
        </span>
      </td>
      <td className="is-num" data-testid="unanswered-eligible">
        {item.eligibleProviderCount}
      </td>
      {canReadNotifications ? (
        <td data-testid="unanswered-notifications">
          {item.notifications ? (
            <div className="cell-stack">
              <span>
                {NOTIFICATION_OUTCOME_LABELS.SENT} {item.notifications.sent} · {NOTIFICATION_OUTCOME_LABELS.PENDING}{' '}
                {item.notifications.pending} · {NOTIFICATION_OUTCOME_LABELS.FAILED} {item.notifications.failed}
              </span>
              <Link className="cell-muted" href={requestAvailableLogsHref(item.id)} data-testid="unanswered-logs-link">
                Kayıtları aç
              </Link>
            </div>
          ) : (
            '—'
          )}
        </td>
      ) : null}
      <td>{item.expiresAt ? formatDateTime(item.expiresAt) : '—'}</td>
      <td className="col-actions">
        <Link
          className="btn btn-secondary btn-sm"
          href={`/requests/${encodeURIComponent(item.id)}?tab=ulasim`}
          aria-label={`${ref} talebinin ulaşım durumu`}
        >
          Ulaşım
        </Link>
      </td>
    </tr>
  );
}

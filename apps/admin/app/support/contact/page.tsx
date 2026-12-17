import {
  apiFetch,
  formatDateTime,
  requireAdmin,
  type ContactMessageEntry,
  type ContactMessageListResponse,
} from '../../../lib/api';
import {
  CONTACT_MESSAGE_VIEWS,
  contactMessageTopicLabel,
  contactReplyHref,
  parseContactMessageView,
  readContactMessageError,
  type ContactMessageView,
} from '../../../lib/contact-messages';
import { formatCount } from '../../../lib/pagination';
import { DataTable, type DataColumn } from '../../../components/data-table';
import { EmptyState } from '../../../components/empty-state';
import { PageHeader } from '../../../components/page-header';
import { Pagination } from '../../../components/pagination';
import { SavedViewTabs, type TabItem } from '../../../components/tabs';
import { changeContactMessageStatusAction } from './actions';

/**
 * U-09: what visitors wrote on the public contact page.
 *
 * A separate list from the support tickets on purpose. A ticket belongs to an
 * account and its answer appears in that account's panel; a message here comes
 * from an address nobody has proven, so there is no account to open and the
 * answer goes out from the operator's own mail program.
 */

export const dynamic = 'force-dynamic';

const PATH = '/support/contact';
const PAGE_SIZE = 25;

const SCREEN_INFO =
  'İletişim sayfasından, giriş yapmadan gönderilen mesajlar. E-posta adresi doğrulanmamıştır: yazan kişinin hesabın sahibi olduğunu varsaymayın, hesap bilgisini yanıtta paylaşmayın. "E-postayla yanıtla" kendi posta programınızı açar; yanıtladıktan sonra mesajı "Yanıtlandı" olarak işaretleyin.';

const COLUMNS: DataColumn[] = [
  { key: 'sender', label: 'Gönderen' },
  { key: 'message', label: 'Mesaj' },
  { key: 'created', label: 'Geldiği zaman' },
  { key: 'status', label: 'Durum' },
  { key: 'actions', label: 'İşlem', srOnly: true },
];

type ContactMessagesPageProps = {
  searchParams: Promise<{
    status?: string | string[];
    page?: string;
    saved?: string;
    error?: string | string[];
  }>;
};

export default async function ContactMessagesPage({ searchParams }: ContactMessagesPageProps) {
  const { can } = await requireAdmin('SUPPORT_READ');
  const canWrite = can('SUPPORT_WRITE');

  const params = await searchParams;
  const view = parseContactMessageView(params.status);
  const parsedPage = Number.parseInt(params.page ?? '', 10);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
  const error = readContactMessageError(params.error);

  const response = await apiFetch<ContactMessageListResponse>(
    `/admin/contact-messages?${new URLSearchParams({
      status: view,
      page: String(page),
      pageSize: String(PAGE_SIZE),
    }).toString()}`,
  );

  const waiting = response.statusCounts.NEW;
  const views: TabItem[] = CONTACT_MESSAGE_VIEWS.map((entry) => ({
    key: entry.key,
    label: entry.label,
    count: response.statusCounts[entry.key],
    testId: `contact-view-${entry.key.toLowerCase()}`,
  }));

  return (
    <main className="support-page">
      <PageHeader
        title="İletişim mesajları"
        subtitle={waiting === 0 ? 'Yanıt bekleyen mesaj yok' : `${formatCount(waiting)} mesaj yanıt bekliyor`}
        info={SCREEN_INFO}
      />

      {error ? (
        <div className="notice notice-error detail-notice" role="alert" data-testid="contact-status-error">
          {error}
        </div>
      ) : params.saved === 'HANDLED' || params.saved === 'NEW' ? (
        <div className="notice notice-success detail-notice" role="status" data-testid="contact-status-saved">
          {params.saved === 'HANDLED' ? 'Mesaj yanıtlandı olarak işaretlendi.' : 'Mesaj yeniden yanıt bekleyenlere alındı.'}
        </div>
      ) : null}

      <SavedViewTabs
        label="Mesaj görünümleri"
        items={views}
        active={view}
        path={PATH}
        params={{}}
        param="status"
        defaultKey="NEW"
        testId="contact-views"
      />

      <div className="data-list-card">
        {response.items.length === 0 ? (
          <EmptyState
            title={view === 'NEW' ? 'Yanıt bekleyen mesaj yok' : 'Yanıtlanan mesaj yok'}
            description={
              view === 'NEW'
                ? 'Biri iletişim sayfasından yazdığında mesajı burada görünür.'
                : 'Yanıtlandı olarak işaretlenen mesajlar burada kalır.'
            }
          />
        ) : (
          <DataTable caption="İletişim mesajları" columns={COLUMNS} minWidth={900} testId="contact-message-table">
            {response.items.map((message) => (
              <ContactMessageRow key={message.id} message={message} view={view} canWrite={canWrite} />
            ))}
          </DataTable>
        )}
        {response.total > 0 ? (
          <Pagination
            path={PATH}
            params={view === 'NEW' ? {} : { status: view }}
            page={response.page}
            pageSize={response.pageSize}
            total={response.total}
            hasNextPage={response.hasNextPage}
            noun="mesaj"
            summaryTestId="contact-page-summary"
          />
        ) : null}
      </div>
    </main>
  );
}

function ContactMessageRow({
  message,
  view,
  canWrite,
}: {
  message: ContactMessageEntry;
  view: ContactMessageView;
  canWrite: boolean;
}) {
  const handled = message.status === 'HANDLED';
  return (
    <tr data-testid="contact-message-row" data-status={message.status}>
      <td>
        <div className="cell-stack">
          <strong className="cell-break">{message.name}</strong>
          <span className="cell-muted cell-break">{message.email}</span>
        </div>
      </td>
      <td>
        <div className="cell-stack">
          <span className="cell-muted">{contactMessageTopicLabel(message.topic)}</span>
          <p className="contact-message-body cell-break">{message.body}</p>
        </div>
      </td>
      <td>{formatDateTime(message.createdAt)}</td>
      <td>
        <div className="cell-stack">
          <span className={handled ? 'badge badge-muted' : 'badge badge-bad'}>
            {handled ? 'Yanıtlandı' : 'Yanıt bekliyor'}
          </span>
          {handled && message.handledAt ? (
            <span className="cell-muted">
              {formatDateTime(message.handledAt)}
              {message.handledBy ? ` · ${message.handledBy.name ?? message.handledBy.email ?? 'İsimsiz yönetici'}` : ''}
            </span>
          ) : null}
        </div>
      </td>
      <td className="col-actions">
        <div className="contact-message-actions">
          <a className="btn btn-secondary btn-sm" href={contactReplyHref(message.email, message.topic)}>
            E-postayla yanıtla
          </a>
          {canWrite ? (
            <form action={changeContactMessageStatusAction}>
              <input type="hidden" name="id" value={message.id} />
              <input type="hidden" name="view" value={view} />
              {/* A field, not the button's own value: a click before the scripts arrive is replayed without its button. */}
              <input type="hidden" name="status" value={handled ? 'NEW' : 'HANDLED'} />
              <button
                className="btn btn-secondary btn-sm"
                type="submit"
                aria-label={`${handled ? 'Yeniden aç' : 'Yanıtlandı olarak işaretle'}: ${message.name}`}
                data-testid="contact-message-toggle"
              >
                {handled ? 'Yeniden aç' : 'Yanıtlandı'}
              </button>
            </form>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

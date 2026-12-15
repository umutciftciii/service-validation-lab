import Link from 'next/link';
import { formatDateTime } from '@taktic/shared';
import { DataTable, type DataColumn } from '../../../components/data-table';
import { EmptyState } from '../../../components/empty-state';
import { KeyValueList, type KeyValueItem } from '../../../components/key-value-list';
import {
  formatAge,
  NOTIFICATION_OUTCOME_LABELS,
  PRIORITY_BADGE,
  priorityLabel,
  REACH_STATE_BADGE,
  REACH_STATE_DESCRIPTIONS,
  REACH_STATE_LABELS,
  requestAvailableLogsHref,
  type RequestReachPanel as ReachPanelData,
} from '../../../lib/request-reach';

/**
 * G-10 PR-B — the request detail's "Ulaşım durumu" tab, from
 * `GET /admin/service-requests/:id/reach`. Read-only: it says where the
 * request stands with the businesses that could answer it and links to the
 * existing records; it never notifies or assigns anybody.
 *
 * Each block is drawn only when the API sent it: the mail counts
 * (NOTIFICATION_LOGS_READ) and the named businesses (PROVIDERS_READ). The
 * per-business mail status needs both, and the business link needs
 * PROVIDERS_READ_DETAIL (the provider page's own gate).
 */
export function RequestReachPanel({
  reach,
  can,
}: {
  reach: ReachPanelData;
  can: { readNotifications: boolean; openProviders: boolean };
}) {
  const items: KeyValueItem[] = [
    {
      label: 'Durum',
      value: (
        <span className={REACH_STATE_BADGE[reach.state]} data-testid="reach-state" data-state={reach.state}>
          {REACH_STATE_LABELS[reach.state]}
        </span>
      ),
    },
    { label: 'Mevcut tur', value: `Tur ${reach.currentRound.roundNumber}` },
    {
      label: 'Yayın',
      value: reach.currentRound.publishedAt ? formatDateTime(reach.currentRound.publishedAt) : null,
    },
    {
      label: 'Süre sonu',
      value: reach.currentRound.expiresAt ? formatDateTime(reach.currentRound.expiresAt) : null,
    },
    ...(reach.ageHours !== undefined && reach.priority
      ? [
          {
            label: 'Teklifsiz geçen süre',
            value: (
              <span data-testid="reach-age">
                {formatAge(reach.ageHours)}{' '}
                <span className={PRIORITY_BADGE[reach.priority]}>{priorityLabel(reach.priority, reach.thresholds)}</span>
              </span>
            ),
          },
        ]
      : []),
    ...(reach.eligibleProviderCount !== undefined
      ? [
          {
            label: 'Teklif verebilecek hizmet veren',
            value: <span data-testid="reach-eligible-count">{reach.eligibleProviderCount}</span>,
          },
        ]
      : []),
    ...(reach.visibleOfferCount !== undefined
      ? [{ label: 'Görünür teklif (bu tur)', value: String(reach.visibleOfferCount) }]
      : []),
  ];

  return (
    <div className="reach-panel" data-testid="reach-panel">
      <p className="cell-muted" data-testid="reach-description">
        {REACH_STATE_DESCRIPTIONS[reach.state]}
      </p>
      <KeyValueList items={items} />

      {reach.notifications ? (
        <div data-testid="reach-notifications">
          <h3 className="form-section-title">Bu turun yeni talep e-postaları</h3>
          <KeyValueList
            items={[
              { label: NOTIFICATION_OUTCOME_LABELS.SENT, value: String(reach.notifications.sent) },
              { label: NOTIFICATION_OUTCOME_LABELS.PENDING, value: String(reach.notifications.pending) },
              { label: NOTIFICATION_OUTCOME_LABELS.FAILED, value: String(reach.notifications.failed) },
              {
                label: 'Teklif verebilecek olana gönderilen',
                value: String(reach.notifications.sentToEligible),
              },
            ]}
          />
          <p className="cell-muted">
            “Gönderildi” e-posta sağlayıcısının kabulüdür; teslim ya da okunma kanıtı değildir.
          </p>
          {can.readNotifications ? (
            <Link
              className="btn btn-secondary btn-sm"
              href={requestAvailableLogsHref(reach.requestId)}
              data-testid="reach-logs-link"
            >
              Bildirim kayıtlarını aç
            </Link>
          ) : null}
        </div>
      ) : null}

      {reach.providers ? <EligibleProviders providers={reach.providers} requestId={reach.requestId} can={can} /> : null}
    </div>
  );
}

function EligibleProviders({
  providers,
  requestId,
  can,
}: {
  providers: NonNullable<ReachPanelData['providers']>;
  requestId: string;
  can: { readNotifications: boolean; openProviders: boolean };
}) {
  const showStatus = providers.items.some((item) => item.notificationStatus !== undefined);
  const columns: DataColumn[] = [
    { key: 'business', label: 'Hizmet veren' },
    ...(showStatus ? [{ key: 'mail', label: 'Bu turun e-postası' }] : []),
    { key: 'actions', label: 'Bağlantılar', srOnly: true },
  ];

  return (
    <div data-testid="reach-providers">
      <h3 className="form-section-title">Teklif verebilecek hizmet verenler</h3>
      {providers.items.length === 0 ? (
        <EmptyState title="Şu anda teklif verebilecek uygun hizmet veren yok." />
      ) : (
        <>
          <DataTable caption="Teklif verebilecek hizmet verenler" columns={columns} testId="reach-provider-table">
            {providers.items.map((item) => (
              <tr key={item.id} data-testid="reach-provider-row" data-provider-id={item.id}>
                <td>{item.businessName}</td>
                {showStatus ? (
                  <td>{item.notificationStatus ? NOTIFICATION_OUTCOME_LABELS[item.notificationStatus] : 'Kayıt yok'}</td>
                ) : null}
                <td className="col-actions">
                  <div className="inline-actions">
                    {can.openProviders ? (
                      <Link className="btn btn-ghost btn-sm" href={`/providers/${encodeURIComponent(item.id)}`}>
                        Hizmet veren
                      </Link>
                    ) : null}
                    {showStatus && can.readNotifications ? (
                      <Link className="btn btn-ghost btn-sm" href={requestAvailableLogsHref(requestId, item.id)}>
                        Kayıtlar
                      </Link>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </DataTable>
          {providers.truncated ? (
            <p className="cell-muted" data-testid="reach-providers-truncated">
              {providers.total} hizmet verenden ilk {providers.items.length} tanesi gösteriliyor.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

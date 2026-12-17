import Link from 'next/link';
import type { ProviderStatus, Rejection } from '../../lib/api';

/**
 * What a provider is told about their own account's status, on their panel.
 *
 * What an operator wrote stays on the admin screens and in the status history;
 * the provider's own API projection does not carry it (PROVIDER-STATUS-001).
 * A refused application names its standard reason and the next step (D3), and
 * links the way back when `correctHref` is given (H-04). One refused before the
 * standard reasons existed names none. A suspension never gives a reason.
 */
export function ProviderStatusNotice({
  status,
  rejection = null,
  correctHref,
}: {
  status: ProviderStatus;
  rejection?: Rejection | null;
  correctHref?: string;
}) {
  if (status === 'PENDING_REVIEW') {
    return (
      <div className="pdash-notice" data-testid="provider-status-notice">
        Başvurunuz inceleniyor. Onaylandıktan sonra uygun taleplere teklif verebilirsiniz.
      </div>
    );
  }

  if (status === 'REJECTED') {
    return (
      <div className="pdash-notice pdash-notice-error notice-prose" role="status" data-testid="provider-status-notice">
        <p>
          Başvurunuz şu aşamada onaylanmadı.
          {rejection ? (
            <>
              {' '}
              <strong>Gerekçe:</strong> {rejection.label}. {rejection.nextStep}
            </>
          ) : null}
        </p>
        <p>
          {correctHref ? (
            <>
              <Link href={correctHref}>Başvurunuzu düzeltip yeniden gönderebilirsiniz</Link>. Sorularınız için{' '}
            </>
          ) : (
            'Bilgilerinizi düzeltip aşağıdan yeniden gönderebilirsiniz. Sorularınız için '
          )}
          <Link href="/destek">Destek</Link> üzerinden bize yazabilirsiniz.
        </p>
      </div>
    );
  }

  if (status === 'SUSPENDED') {
    return (
      <div className="pdash-notice pdash-notice-warn notice-prose" role="status" data-testid="provider-status-notice">
        Hesabınız şu anda yeni iş almaya kapalı: yeni talepleri göremez ve teklif veremezsiniz. Kabul edilmiş
        işleriniz ve bu işlerdeki mesajlaşmanız devam eder. Bilgi veya inceleme talebi için{' '}
        <Link href="/destek">Destek</Link> üzerinden bize yazabilirsiniz.
      </div>
    );
  }

  return null;
}

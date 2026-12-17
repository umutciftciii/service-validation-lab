import { ApiError } from '../../../../lib/api';

/** Said in place of a buy button where no purchase can be opened (H-07). */
export const SALES_CLOSED_TEXT = 'Paket satışı şu anda kapalı.';

export function SalesClosedNotice() {
  return (
    <div className="pdash-notice" role="status" data-testid="sales-closed-notice" style={{ marginTop: 24 }}>
      <span>
        <strong>{SALES_CLOSED_TEXT}</strong> Mevcut krediniz ve paketleriniz geçerlidir; teklif
        vermeye devam edebilirsiniz. Satış açıldığında paketleri buradan alabilirsiniz.
      </span>
    </div>
  );
}

/**
 * Whether the API refused a checkout because this deployment sells nothing —
 * a form left open from before. Kept out of the `'use server'` files so it is
 * not itself an action.
 */
export function isSalesClosedRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) {
    return false;
  }
  try {
    return (JSON.parse(error.body) as { code?: unknown }).code === 'MOCK_PAYMENT_UNAVAILABLE';
  } catch {
    return false;
  }
}

'use server';

import { apiFetch, type RefundScanExecuteResponse, type RefundScanResponse } from '../../lib/api';
import { readRefusal, refusalSentence } from '../../lib/api-refusal';
import { rethrowNextControlFlow } from '../../lib/next-control-flow';
import { hasConfirmationProof } from '../../lib/confirmation-proof-server';
import { CONFIRMATION_PROOF_REFUSAL_MESSAGE } from '../../lib/confirmation-proof-keys';
import { scanQuery } from './scan-query';

/**
 * The refund scan's two calls, made from this server rather than the browser.
 *
 * The endpoints, the bodies and the permissions are the ones the screen always
 * used — `GET /offers/refund-scan?page&pageSize` (OFFER_REFUND_SCAN_READ; paged
 * since API-REFUND-SCAN-PAGINATION-001) and
 * `POST /offers/refund-scan/execute {limit}` (OFFER_REFUND_EXECUTE). What moved
 * is the caller. The browser used to call the API directly at an address
 * inlined when the app was built, which is the one place this panel did so:
 * every other admin write is a server action through `apiFetch`, which reads
 * the API's address at run time and turns a 401/403 into the sign-in form or
 * /yetkisiz instead of printing the API's raw refusal.
 *
 * A refusal the operator can act on (a limit out of range, a failed run) comes
 * back as a message; a navigation (401/403) is rethrown for Next to follow.
 */

export type RefundScanActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

export async function refreshRefundScanAction(page: number): Promise<RefundScanActionResult<RefundScanResponse>> {
  try {
    return { ok: true, data: await apiFetch<RefundScanResponse>(`/offers/refund-scan?${scanQuery(page)}`) };
  } catch (error) {
    return refusal(error, 'Tarama yapılamadı. Biraz sonra yeniden deneyin.');
  }
}

export async function executeRefundScanAction(
  limit: number,
  confirmationProof: string | null,
): Promise<RefundScanActionResult<RefundScanExecuteResponse>> {
  // The bulk refund is confirmed in a dialog, whose proof the client hands
  // over with the call; without it nothing is refunded
  // (ADMIN-DESTRUCTIVE-CONFIRMATION-001).
  if (!(await hasConfirmationProof(confirmationProof, 'refund-scan.execute'))) {
    return { ok: false, error: CONFIRMATION_PROOF_REFUSAL_MESSAGE };
  }
  try {
    return {
      ok: true,
      data: await apiFetch<RefundScanExecuteResponse>('/offers/refund-scan/execute', {
        method: 'POST',
        body: JSON.stringify({ limit }),
      }),
    };
  } catch (error) {
    return refusal(error, 'İadeler çalıştırılamadı. Adet alanını kontrol edin ve listeyi yenileyip yeniden deneyin.');
  }
}

function refusal(error: unknown, fallback: string): { ok: false; error: string } {
  rethrowNextControlFlow(error);
  const refused = readRefusal(error);
  if (refused) {
    return { ok: false, error: refusalSentence(refused, fallback) };
  }
  throw error;
}

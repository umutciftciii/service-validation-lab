'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { apiFetch, PackagePurchase, PackagePurchaseStatus, readConflict } from '../../lib/api';
import { readRefusal } from '../../lib/api-refusal';
import { hasConfirmationProof } from '../../lib/confirmation-proof-server';
import { CONFIRMATION_PROOF_REFUSAL_MESSAGE } from '../../lib/confirmation-proof-keys';

const PURCHASE_MOVED_MESSAGE =
  'Satın almanın durumu siz bu sayfadayken değişti; işleminiz uygulanmadı. Güncel durum aşağıda.';

const PURCHASE_FAILED_MESSAGE = 'Satın almanın durumu değiştirilemedi. Kayıt değişmedi; biraz sonra yeniden deneyin.';

export async function updatePackagePurchaseStatusAction(formData: FormData) {
  // `purchaseId`, not `id`: a control named "id" shadows `form.id`, and React
  // then tags the submitter's name/value with a `form` attribute naming no
  // form — the chosen `status` never reached the API (ADMIN-DESIGN-001 Faz 3D,
  // where the status became the pressed button's value).
  const id = readFormString(formData, 'purchaseId');
  const status = readFormString(formData, 'status') as PackagePurchaseStatus;
  const adminNote = readOptionalFormString(formData, 'adminNote');

  // Both corrections (İptal, Süresi doldu) are confirmed in a dialog
  // (ADMIN-DESTRUCTIVE-CONFIRMATION-001).
  if (!(await hasConfirmationProof(formData, 'package-purchase.status'))) {
    redirect(`/package-purchases/${id}?statusError=${encodeURIComponent(CONFIRMATION_PROOF_REFUSAL_MESSAGE)}`);
  }

  try {
    await apiFetch<PackagePurchase>(`/package-purchases/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status, adminNote }),
    });
  } catch (error) {
    // API-HARDENING-001: a paid purchase with a held credit is not the
    // operator's to cancel. The detail page already says so; this is the
    // answer for a submission that bypassed the hidden form.
    const conflict = readConflict(error);
    if (conflict?.code === 'PURCHASE_CREDIT_HOLD_OPEN') {
      redirect(`/package-purchases/${id}`);
    }
    // A-03: paid, or closed by a colleague, while this page was open. The page
    // is read again, so the status beside the sentence is the current one.
    if (conflict) {
      redirect(`/package-purchases/${id}?statusError=${encodeURIComponent(PURCHASE_MOVED_MESSAGE)}`);
    }
    // A-04: anything else the API refused; nothing was written.
    if (readRefusal(error)) {
      redirect(`/package-purchases/${id}?statusError=${encodeURIComponent(PURCHASE_FAILED_MESSAGE)}`);
    }
    throw error;
  }

  revalidatePath('/package-purchases');
  revalidatePath(`/package-purchases/${id}`);
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

function readOptionalFormString(formData: FormData, key: string) {
  const value = readFormString(formData, key).trim();
  return value ? value : null;
}

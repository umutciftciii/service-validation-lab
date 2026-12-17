'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  AdminProviderServiceCategories,
  ApiError,
  apiFetch,
  ProviderClaimInviteResult,
  ProviderProfile,
  ProviderStatus,
} from '../../lib/api';
import { readRefusal, refusalSentence } from '../../lib/api-refusal';
import { refusedState, type RefusalFormState } from '../../lib/refusal-form-state';
import { rethrowNextControlFlow } from '../../lib/next-control-flow';
import { providerStatusProofKey, type ProviderStatusProofKey } from './[id]/provider-status-proof';
import { hasConfirmationProof } from '../../lib/confirmation-proof-server';

/**
 * Moves a provider to another status, with the note and the rejection reason
 * the form carries, and says how it went.
 *
 * The outcome is a short code in the query string and nothing more; the API's
 * own message is not carried through a URL. A 401/403 is a navigation (to
 * /login or /yetkisiz) and is re-thrown, never turned into "could not save"
 * (F14).
 */
export async function updateProviderStatusAction(formData: FormData) {
  const id = readFormString(formData, 'id');
  const status = readFormString(formData, 'status') as ProviderStatus;

  // The moves the screen asks about (`providerStatusProofKey`: suspending,
  // rejecting, taking an approved business out of approval — Faz 1; approving
  // and moving into DRAFT — Faz 2) need the dialog's proof for that move; the
  // rest go straight through (ADMIN-DESTRUCTIVE-CONFIRMATION-001). Judged
  // against the stored status, not one the form says it had.
  const proofKey = await providerStatusProofKeyFor(id, status);
  if (proofKey && !(await hasConfirmationProof(formData, proofKey))) {
    redirect(`/providers/${id}?statusError=confirmation#durum-yonetimi`);
  }

  try {
    await apiFetch<ProviderProfile>(`/providers/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({
        status,
        moderationNote: readOptionalFormString(formData, 'moderationNote'),
        rejectionCode: readOptionalFormString(formData, 'rejectionCode'),
        suspensionReason: readOptionalFormString(formData, 'suspensionReason'),
      }),
    });
  } catch (error) {
    rethrowNextControlFlow(error);
    redirect(`/providers/${id}?statusError=${error instanceof ApiError && error.status === 400 ? 'invalid' : 'error'}#durum-yonetimi`);
  }

  revalidatePath('/providers');
  revalidatePath(`/providers/${id}`);
  redirect(`/providers/${id}?statusSaved=1#durum-yonetimi`);
}

/**
 * Binds this provider to a category, or says why it could not.
 *
 * The search text the operator typed is carried back in the redirect so the
 * result lands on the list they were working through rather than resetting it —
 * attaching five providers to one draft is the actual task, and losing the
 * query after each one would make it five searches.
 */
export async function addProviderServiceCategoryAction(formData: FormData) {
  const id = readFormString(formData, 'id');
  const categoryId = readFormString(formData, 'categoryId');
  const query = readFormString(formData, 'categoryQuery');

  let result: AdminProviderServiceCategories & { created: boolean };
  try {
    result = await apiFetch<AdminProviderServiceCategories & { created: boolean }>(
      `/providers/${id}/service-categories`,
      { method: 'POST', body: JSON.stringify({ categoryId }) },
    );
  } catch (error) {
    rethrowNextControlFlow(error);
    redirect(providerCategoryUrl(id, query, categoryFailureCode(error)));
  }

  revalidatePath('/providers');
  revalidatePath(`/providers/${id}`);
  // "Added" and "was already there" are different sentences on purpose: the
  // second is what an operator sees when they attach the same pair twice, and
  // it has to read as a completed request rather than as a silent no-op.
  redirect(providerCategoryUrl(id, query, result.created ? 'added' : 'already'));
}

/**
 * A-07: corrects a provider's business details (PROVIDERS_WRITE). Refusals stay
 * on the form with what was typed; a save goes back to the provider's page.
 */
export async function updateProviderDetailsAction(
  previous: RefusalFormState,
  formData: FormData,
): Promise<RefusalFormState> {
  const id = readFormString(formData, 'providerId');

  try {
    await apiFetch<ProviderProfile>(`/providers/${encodeURIComponent(id)}/details`, {
      method: 'PATCH',
      body: JSON.stringify({
        businessName: readFormString(formData, 'businessName'),
        contactName: readFormString(formData, 'contactName'),
        phone: readFormString(formData, 'phone'),
        email: readOptionalFormString(formData, 'email'),
        city: readFormString(formData, 'city'),
        district: readFormString(formData, 'district'),
        addressNote: readOptionalFormString(formData, 'addressNote'),
        description: readOptionalFormString(formData, 'description'),
      }),
    });
  } catch (error) {
    rethrowNextControlFlow(error);
    const refused = readRefusal(error);
    if (!refused) throw error;
    return refusedState(previous, refusalSentence(refused, 'Bilgiler kaydedilemedi. Alanları kontrol edip yeniden deneyin.'));
  }

  revalidatePath('/providers');
  revalidatePath(`/providers/${id}`);
  redirect(`/providers/${id}?detailsSaved=1`);
}

export async function removeProviderServiceCategoryAction(formData: FormData) {
  const id = readFormString(formData, 'id');
  const categoryId = readFormString(formData, 'categoryId');
  const query = readFormString(formData, 'categoryQuery');

  // Removing a binding is confirmed in a dialog (ADMIN-DESTRUCTIVE-CONFIRMATION-001).
  if (!(await hasConfirmationProof(formData, 'provider.category-remove'))) {
    redirect(providerCategoryUrl(id, query, 'confirmation'));
  }

  try {
    await apiFetch<AdminProviderServiceCategories>(
      `/providers/${id}/service-categories/${categoryId}`,
      { method: 'DELETE' },
    );
  } catch (error) {
    rethrowNextControlFlow(error);
    redirect(providerCategoryUrl(id, query, categoryFailureCode(error)));
  }

  revalidatePath('/providers');
  revalidatePath(`/providers/${id}`);
  redirect(providerCategoryUrl(id, query, 'removed'));
}

/**
 * The proof moving this provider to `to` needs, or null for a direct move. A
 * provider that cannot be read is treated as needing the Faz 1 confirmation
 * (or the approval's, for a move into APPROVED): the refusal is the safe
 * answer, and the screen that posts here reads it anyway.
 */
async function providerStatusProofKeyFor(id: string, to: ProviderStatus): Promise<ProviderStatusProofKey | null> {
  let from: ProviderStatus;
  try {
    from = (await apiFetch<ProviderProfile>(`/providers/${id}`)).status;
  } catch (error) {
    rethrowNextControlFlow(error);
    return to === 'APPROVED' ? 'provider.approve' : to === 'DRAFT' ? 'provider.draft' : 'provider.status';
  }
  return providerStatusProofKey(from, to);
}

function providerCategoryUrl(id: string, query: string, notice: string): string {
  const params = new URLSearchParams({ categoryNotice: notice });
  if (query.trim()) {
    params.set('categoryQuery', query.trim());
  }

  return `/providers/${id}?${params.toString()}#hizmet-kategorileri`;
}

/** Maps a refusal onto a short code the screen explains in its own words. */
function categoryFailureCode(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'error';
  }

  if (error.body.includes('CATEGORY_NOT_ASSIGNABLE')) {
    return 'not-assignable';
  }

  if (error.status === 404) {
    return 'not-found';
  }

  return 'error';
}

/**
 * Sends the applicant behind an unowned application a fresh claim link.
 *
 * The API answers with a status and an expiry only — no token, no URL, no
 * address — and this action passes on nothing more than an outcome code in the
 * query string. The operator can see the application's own contact address on
 * the same page; the link itself is between the platform and that mailbox.
 */
export async function sendProviderClaimInviteAction(formData: FormData) {
  const id = readFormString(formData, 'id');

  let result: ProviderClaimInviteResult;
  try {
    result = await apiFetch<ProviderClaimInviteResult>(`/providers/${id}/claim-invitations`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  } catch (error) {
    rethrowNextControlFlow(error);
    redirect(`/providers/${id}?claimInvite=${inviteFailureCode(error)}`);
  }

  revalidatePath(`/providers/${id}`);
  redirect(`/providers/${id}?claimInvite=${result.delivery === 'SENT' ? 'sent' : 'undelivered'}`);
}

/**
 * Maps a refusal onto a short, stable code the screen explains in its own
 * words. The API's message is deliberately not carried through a URL.
 */
function inviteFailureCode(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'error';
  }

  if (error.status === 429) {
    return 'rate-limited';
  }

  for (const code of ['CLAIM_EMAIL_MISSING', 'CLAIM_ALREADY_COMPLETED', 'CLAIM_NOT_AVAILABLE']) {
    if (error.body.includes(code)) {
      return code.toLowerCase().replace(/_/g, '-');
    }
  }

  if (error.body.includes('PROVIDER_CLAIM_DISABLED')) {
    return 'disabled';
  }

  return 'error';
}

function readFormString(formData: FormData, key: string) {
  const value = formData.get(key);
  return typeof value === 'string' ? value : '';
}

function readOptionalFormString(formData: FormData, key: string) {
  const value = readFormString(formData, key).trim();
  return value ? value : null;
}

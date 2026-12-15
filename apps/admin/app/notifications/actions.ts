'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { apiFetch, NotificationLogEntry } from '../../lib/api';
import { CONFIRMATION_PROOF_REFUSAL_MESSAGE } from '../../lib/confirmation-proof-keys';
import { hasConfirmationProof } from '../../lib/confirmation-proof-server';
import { rethrowNextControlFlow } from '../../lib/next-control-flow';

/** The proof an uncertain row's retry needs (G11-A). */
const UNCERTAIN_RETRY = 'notification.retry-uncertain';

/**
 * Asks the API to re-send one failed notification.
 *
 * The action forwards an id and the operator's reason (G11-A, K1), nothing
 * else. There is no recipient, no template and no message content here to
 * forward — the API rebuilds all of it from domain data — so a tampered form
 * can only ever name a different row, which the API then judges by its own
 * rules. The reason is checked again by the API, which refuses one that
 * carries an address, a phone number or a link.
 *
 * A row whose first attempt may already have been delivered (UNCERTAIN, read
 * from the API rather than from the form) needs the operator's explicit
 * confirmation: the dialog's single-use proof. The API's own gate is still what
 * keeps a repeat from becoming a second copy.
 *
 * The outcome is carried back in the query string rather than swallowed,
 * because a retry that ran and failed again looks identical to one that never
 * ran unless the screen says so.
 */
export async function retryNotificationAction(formData: FormData) {
  const id = readString(formData, 'id');
  if (!id) {
    redirect('/notifications');
  }

  const target = readString(formData, 'returnTo') || `/notifications/${id}`;
  const reason = readString(formData, 'reason');

  let entry: NotificationLogEntry | null = null;
  let errorMessage: string | null = null;

  try {
    const current = await apiFetch<NotificationLogEntry>(
      `/notification-logs/${encodeURIComponent(id)}`,
    );
    const uncertain = current.deliveryCertainty === 'UNCERTAIN';
    if (uncertain && !(await hasConfirmationProof(formData, UNCERTAIN_RETRY))) {
      errorMessage = CONFIRMATION_PROOF_REFUSAL_MESSAGE;
    } else {
      // The acknowledgement travels only with a verified proof. If the row
      // became uncertain after this read, the API refuses the unacknowledged
      // retry on its own.
      entry = await apiFetch<NotificationLogEntry>(
        `/notification-logs/${encodeURIComponent(id)}/retry`,
        {
          method: 'POST',
          body: JSON.stringify(uncertain ? { reason, acknowledgeUncertain: true } : { reason }),
        },
      );
    }
  } catch (error) {
    rethrowNextControlFlow(error);
    errorMessage = extractApiMessage(error);
  }

  revalidatePath('/notifications');
  revalidatePath(`/notifications/${id}`);

  if (errorMessage) {
    redirect(withParams(target, { retry: 'error', message: errorMessage }));
  }

  // A settled attempt, either way. SENT is the success; anything else means the
  // send ran and did not land, and the row's own error class explains it.
  redirect(withParams(target, { retry: entry?.status === 'SENT' ? 'sent' : 'failed' }));
}

function withParams(target: string, params: Record<string, string>): string {
  const [path, existing] = target.split('?');
  const search = new URLSearchParams(existing ?? '');
  for (const [key, value] of Object.entries(params)) {
    search.set(key, value);
  }

  return `${path}?${search.toString()}`;
}

function readString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function extractApiMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'Beklenmeyen hata.';
  const raw = error.message;
  try {
    const parsed = JSON.parse(raw) as { message?: string | string[]; error?: string };
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.message)) return parsed.message.join(' · ');
      if (typeof parsed.message === 'string') return parsed.message;
      if (typeof parsed.error === 'string') return parsed.error;
    }
  } catch {
    /* fall through */
  }
  return raw || 'Beklenmeyen hata.';
}

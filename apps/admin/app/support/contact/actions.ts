'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiError, apiFetch, type ContactMessageEntry } from '../../../lib/api';
import { contactMessageErrorKey, parseContactMessageView, type ContactMessageErrorKey } from '../../../lib/contact-messages';
import { rethrowNextControlFlow } from '../../../lib/next-control-flow';

const PATH = '/support/contact';

/** Marks a message answered, or puts it back in the queue. Who did it is the API's record. */
export async function changeContactMessageStatusAction(formData: FormData) {
  const id = String(formData.get('id') ?? '');
  const status = String(formData.get('status') ?? '');
  const view = parseContactMessageView(String(formData.get('view') ?? ''));
  if (!id || (status !== 'NEW' && status !== 'HANDLED')) redirect(PATH);

  let error: ContactMessageErrorKey | null = null;
  try {
    await apiFetch<ContactMessageEntry>(`/admin/contact-messages/${encodeURIComponent(id)}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
  } catch (caught) {
    rethrowNextControlFlow(caught);
    error = contactMessageErrorKey(caught instanceof ApiError ? caught.status : undefined);
  }

  revalidatePath(PATH);
  const query = new URLSearchParams(view === 'NEW' ? {} : { status: view });
  if (error) query.set('error', error);
  else query.set('saved', status);
  redirect(`${PATH}?${query.toString()}`);
}

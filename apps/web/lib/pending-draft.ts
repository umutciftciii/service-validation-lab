import { cookies } from 'next/headers';
import { safeRedirectPathOrNull } from '@taktic/shared';
import { apiUrl } from '../app/api-base';
import type { ParsedSessionCookie } from '../app/session-cookie';
import type { RoutingResolution, RouterSelection } from './api';
import { REQUEST_DRAFT_COOKIE } from './request-draft-cookie';
import { encodeRouterSelections } from './request-flow';

type PendingDraft = {
  formType: 'MARKETPLACE' | 'SHOWCASE_LEAD';
  categorySlug: string;
  cardId: string | null;
  routerSelections: RouterSelection[];
};

/**
 * The form this person left half-way in this browser, as a path, or null
 * (TT-ACT-001).
 *
 * Asked right after a session was issued — sign-in, activation — because the
 * destination carried on an older link can be out of date: an activation mail
 * still held by the cooldown was written before the draft was parked, and
 * points at whatever the person was doing then.
 *
 * The API decides, from two things only the right person in the right browser
 * has together: the HttpOnly draft cookie and the session just issued. Nothing
 * from the address bar or the form takes part, and the path is built here from
 * the draft's own key. A form that no longer opens (a closed category, a vitrin
 * run that ended) answers null, as does any failure: the caller then uses the
 * destination it already had.
 */
export async function pendingDraftPath(session: ParsedSessionCookie): Promise<string | null> {
  const draftToken = (await cookies()).get(REQUEST_DRAFT_COOKIE)?.value;
  if (!draftToken) return null;

  try {
    const response = await fetch(`${apiUrl}/request-drafts/pending`, {
      cache: 'no-store',
      headers: {
        cookie: `${session.name}=${encodeURIComponent(session.value)}; ${REQUEST_DRAFT_COOKIE}=${draftToken}`,
      },
    });
    if (response.status !== 200) return null;
    const draft = (await response.json()) as PendingDraft;
    const path = draft.formType === 'SHOWCASE_LEAD' ? await cardFormPath(draft) : await categoryFormPath(draft);
    return safeRedirectPathOrNull(path);
  } catch {
    return null;
  }
}

async function cardFormPath(draft: PendingDraft): Promise<string | null> {
  if (!draft.cardId) return null;
  const card = encodeURIComponent(draft.cardId);
  const response = await fetch(`${apiUrl}/showcase/cards/${card}`, { cache: 'no-store' });
  return response.ok ? `/vitrin/${card}?step=form` : null;
}

/**
 * A draft is keyed by the category its flow *started* at; a routed one is open
 * on the leaf the answers led to. The API walks the same steps again, exactly
 * as the router screen does, and refuses a category that takes no requests.
 */
async function categoryFormPath(draft: PendingDraft): Promise<string | null> {
  const response = await fetch(`${apiUrl}/categories/routing/resolve`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ entryCategorySlug: draft.categorySlug, selections: draft.routerSelections }),
  });
  if (!response.ok) return null;
  const { categorySlug } = (await response.json()) as RoutingResolution;
  const path = `/categories/${encodeURIComponent(categorySlug)}`;
  if (draft.routerSelections.length === 0) return path;
  const query = new URLSearchParams({
    entry: draft.categorySlug,
    r: encodeRouterSelections(draft.routerSelections),
  });
  return `${path}?${query.toString()}`;
}

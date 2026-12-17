import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import {
  apiFetch,
  fetchOrNotFound,
  getCurrentUser,
  type AuthUser,
  type MessageThreadDetail,
} from '../../../lib/api';
import { IconArrowLeft } from '../../landing-icons';
import { markThreadRead } from '../mark-read';
import { MessagingFrame } from '../panel-frame';
import { ThreadSkeleton } from '../skeletons';
import { ThreadView } from '../thread-view';
import { privatePageMetadata } from '../../../lib/seo-metadata';

export const metadata = privatePageMetadata('Mesajlaşma');

type ThreadPageProps = {
  params: Promise<{ threadId: string }>;
};

/**
 * One conversation.
 *
 * The sign-in check runs before the Suspense boundary below, so an anonymous
 * request never reaches the skeleton: it is answered with a 307 to `/login`
 * carrying this thread's path, exactly like every other protected route.
 */
export default async function ThreadPage({ params }: ThreadPageProps) {
  const { threadId } = await params;

  const user = await getCurrentUser();
  if (!user || (user.role !== 'CUSTOMER' && user.role !== 'PROVIDER')) {
    redirect(`/login?redirectTo=/mesajlar/${threadId}`);
  }

  return (
    <Suspense fallback={<ThreadSkeleton />}>
      <Conversation user={user} threadId={threadId} />
    </Suspense>
  );
}

/**
 * The conversation itself.
 *
 * The whole screen is served from a single API call that already refused
 * anybody who is not one of the two parties — a stranger, a losing provider,
 * another customer — so this page never has to decide who may read it. Being
 * signed in is a different question, and answered above; this is the one the
 * API owns. `fetchOrNotFound` turns that refusal into the shared 404, which
 * says the same thing to somebody who guessed an id as to somebody whose thread
 * really is gone: nothing.
 */
async function Conversation({ user, threadId }: { user: AuthUser; threadId: string }) {
  const thread = await fetchOrNotFound(() =>
    apiFetch<MessageThreadDetail>(`/messages/threads/${threadId}`),
  );

  // Awaited before the frame renders, so the sidebar badge the shell is about
  // to load already reflects this visit. The history above was read first, so
  // what is on screen is what was unread a moment ago — and is now read.
  const readOnly = thread.mode === 'READ_ONLY';
  if (!readOnly) {
    // A read-only (ended) conversation keeps its read mark; the API refuses it.
    await markThreadRead(thread.id);
  }

  return (
    <MessagingFrame user={user}>
      <Link className="cdash-page-back" href="/mesajlar">
        <IconArrowLeft size={14} />
        <span>Mesajlara dön</span>
      </Link>

      <header className="cdash-page-head">
        <span className="kicker">Mesaj</span>
        <h1 className="cdash-page-title" data-testid="thread-title">
          {thread.counterpart.name}
        </h1>
        {readOnly ? (
          <span className="tag tag-neutral thread-closed-tag" data-testid="thread-closed-tag">
            Kapandı · salt okunur
          </span>
        ) : null}
        <p className="cdash-page-sub">
          {thread.request.category.name} ·{' '}
          {thread.request.requestNumber ?? `#${thread.request.id.slice(-6).toUpperCase()}`} ·{' '}
          {thread.request.city}, {thread.request.district}
        </p>
      </header>

      {/*
        Only the newest page is server-rendered: a conversation is read from the
        bottom, and shipping every message a job ever produced in the first
        response is the one thing that would make this screen slow. The view
        loads the rest a page at a time when somebody asks for it.
      */}
      <ThreadView
        threadId={thread.id}
        viewerRole={thread.viewerRole}
        counterpartName={thread.counterpart.name}
        initialMessages={thread.messages}
        initialCursor={thread.latestCursor}
        counterpartHasRead={thread.counterpartHasRead}
        initialOlderCursor={thread.hasMoreBefore ? thread.olderCursor : null}
        readOnly={readOnly}
      />

      <div className="cdash-notice">
        Bu yazışma yalnızca siz ve karşı taraf arasındadır. Ödeme ve iş takibi bu ekran üzerinden
        yapılmaz.
      </div>
    </MessagingFrame>
  );
}

import { CONTACT_MESSAGE_TOPIC_LABELS, type ContactMessageTopic } from '@taktic/shared';

/** U-09: the wording and the links of the contact inbox, free of Next so they can be tested alone. */

export const CONTACT_MESSAGE_VIEWS = [
  { key: 'NEW', label: 'Yanıt bekleyen' },
  { key: 'HANDLED', label: 'Yanıtlanan' },
] as const;

export type ContactMessageView = (typeof CONTACT_MESSAGE_VIEWS)[number]['key'];

export function parseContactMessageView(value: string | string[] | undefined): ContactMessageView {
  return value === 'HANDLED' ? 'HANDLED' : 'NEW';
}

export function contactMessageTopicLabel(topic: ContactMessageTopic): string {
  return CONTACT_MESSAGE_TOPIC_LABELS[topic] ?? 'Diğer';
}

/**
 * Opens the operator's own mail program. The message itself is not quoted into
 * the link: a `mailto:` address ends up in browser history and crash reports.
 */
export function contactReplyHref(email: string, topic: ContactMessageTopic): string {
  const subject = `TakTick: ${contactMessageTopicLabel(topic)} hakkındaki mesajınız`;
  return `mailto:${encodeURIComponent(email).replace(/%40/g, '@')}?subject=${encodeURIComponent(subject)}`;
}

export type ContactMessageErrorKey = 'stale' | 'notFound' | 'failed';

export const CONTACT_MESSAGE_ERROR_MESSAGES: Record<ContactMessageErrorKey, string> = {
  stale: 'Mesajın durumu değişmedi. Başka bir ekip üyesi bu mesajı az önce güncelledi; liste şimdi güncel.',
  notFound: 'Mesaj bulunamadı. Liste şimdi güncel.',
  failed: 'Mesajın durumu değiştirilemedi. Biraz sonra yeniden deneyin.',
};

export function contactMessageErrorKey(status: number | undefined): ContactMessageErrorKey {
  if (status === 409) return 'stale';
  if (status === 404) return 'notFound';
  return 'failed';
}

export function readContactMessageError(value: string | string[] | undefined): string | null {
  return typeof value === 'string' && Object.hasOwn(CONTACT_MESSAGE_ERROR_MESSAGES, value)
    ? CONTACT_MESSAGE_ERROR_MESSAGES[value as ContactMessageErrorKey]
    : null;
}

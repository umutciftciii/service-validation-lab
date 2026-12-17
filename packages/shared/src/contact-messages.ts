import topics from '../contact-message-topics.json';
import limits from '../limits.json';

/** U-09: what the public contact form asks, shared by the web, the panel and (as JSON) the API. */
export type ContactMessageTopic = keyof typeof topics;

export const CONTACT_MESSAGE_TOPIC_LABELS: Readonly<Record<ContactMessageTopic, string>> = topics;
export const CONTACT_MESSAGE_TOPICS = Object.keys(topics) as ContactMessageTopic[];

export const CONTACT_MESSAGE_NAME_MAX_LENGTH = limits.contactMessageNameMaxLength;
export const CONTACT_MESSAGE_BODY_MIN_LENGTH = limits.contactMessageBodyMinLength;
export const CONTACT_MESSAGE_BODY_MAX_LENGTH = limits.supportTicketMessageMaxLength;

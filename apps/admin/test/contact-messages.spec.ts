import { describe, expect, it } from 'vitest';
import {
  CONTACT_MESSAGE_ERROR_MESSAGES,
  contactMessageErrorKey,
  contactMessageTopicLabel,
  contactReplyHref,
  parseContactMessageView,
  readContactMessageError,
} from '../lib/contact-messages';

describe('contact inbox (U-09)', () => {
  it('opens on the waiting messages for anything but HANDLED', () => {
    expect(parseContactMessageView(undefined)).toBe('NEW');
    expect(parseContactMessageView('x')).toBe('NEW');
    expect(parseContactMessageView(['HANDLED', 'NEW'])).toBe('NEW');
    expect(parseContactMessageView('HANDLED')).toBe('HANDLED');
  });

  it('builds a reply link that cannot carry extra mail headers', () => {
    const href = contactReplyHref('a?bcc=x@y.com&b@ornek.com', 'OTHER');
    expect(href.startsWith('mailto:a%3Fbcc%3Dx@y.com%26b@ornek.com?subject=')).toBe(true);
    expect(href.match(/\?/g)).toHaveLength(1);
    expect(contactMessageTopicLabel('OTHER')).not.toBe('');
  });

  it('says each refusal in Turkish and ignores an unknown key', () => {
    expect(contactMessageErrorKey(409)).toBe('stale');
    expect(contactMessageErrorKey(404)).toBe('notFound');
    expect(contactMessageErrorKey(500)).toBe('failed');
    expect(contactMessageErrorKey(undefined)).toBe('failed');
    expect(readContactMessageError('stale')).toBe(CONTACT_MESSAGE_ERROR_MESSAGES.stale);
    expect(readContactMessageError('toString')).toBeNull();
    expect(readContactMessageError('<b>')).toBeNull();
  });
});

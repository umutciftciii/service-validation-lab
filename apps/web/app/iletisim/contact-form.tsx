'use client';

import {
  CONTACT_MESSAGE_BODY_MAX_LENGTH,
  CONTACT_MESSAGE_BODY_MIN_LENGTH,
  CONTACT_MESSAGE_NAME_MAX_LENGTH,
  CONTACT_MESSAGE_TOPICS,
  CONTACT_MESSAGE_TOPIC_LABELS,
} from '@taktic/shared';
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CREDENTIAL_REFUSAL_MESSAGES, TURNSTILE_ACTIONS, type TurnstileWebConfig } from '../../lib/turnstile';
import { TurnstileSlot, useTurnstile } from '../request-fields/turnstile';
import { sendContactMessageAction, type ContactFormState } from './actions';

/**
 * U-09: the form somebody without a session writes to the desk with.
 *
 * The fields are uncontrolled and the form is never replaced by a refusal, so
 * what was typed stays — including what was typed before the scripts arrived.
 * The button waits for them because the form cannot be sent without the
 * security check.
 */
export function ContactForm({ turnstile: config }: { turnstile: TurnstileWebConfig }) {
  const turnstile = useTurnstile(config);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [state, setState] = useState<ContactFormState>({ status: 'idle' });
  const outcomeRef = useRef<HTMLDivElement>(null);

  useEffect(() => setReady(true), []);
  useEffect(() => {
    if (state.status !== 'idle') outcomeRef.current?.focus();
  }, [state]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const read = (name: string) => String(data.get(name) ?? '');
    setPending(true);
    let token: string | null;
    try {
      token = await turnstile.acquire(TURNSTILE_ACTIONS.contactMessage);
    } catch {
      setState({ status: 'error', message: CREDENTIAL_REFUSAL_MESSAGES.verification });
      setPending(false);
      return;
    }
    try {
      setState(
        await sendContactMessageAction({
          fields: { topic: read('topic'), name: read('name'), email: read('email'), message: read('message') },
          token,
        }),
      );
    } catch {
      // The call itself did not go through: no connection, or a page older than the running build.
      setState({
        status: 'error',
        message: 'Mesajınız gönderilemedi. Yazdıklarınızı kopyalayıp sayfayı yenileyin ve tekrar deneyin.',
      });
    } finally {
      setPending(false);
    }
  }

  if (state.status === 'sent') {
    return (
      <div className="notice notice-prose" role="status" tabIndex={-1} ref={outcomeRef} data-testid="contact-sent">
        <p>
          <strong>Mesajınız ulaştı.</strong> Yanıtımızı yazdığınız e-posta adresine göndereceğiz.
        </p>
        <p>
          Beklerken <Link href="/yardim">yardım sayfalarına</Link> bakabilirsiniz.
        </p>
      </div>
    );
  }

  return (
    <form className="contact-form" method="post" onSubmit={onSubmit} aria-busy={pending} data-testid="contact-form">
      <noscript>
        <p className="notice">Bu formu gönderebilmek için tarayıcınızda JavaScript açık olmalıdır.</p>
      </noscript>

      {state.status === 'error' ? (
        <div
          className="notice cdash-notice-error"
          role="alert"
          tabIndex={-1}
          ref={outcomeRef}
          data-testid="contact-error"
        >
          {state.message}
        </div>
      ) : null}

      <label className="field">
        <span className="field-label">Konu *</span>
        <select className="sel" name="topic" required defaultValue="">
          <option value="" disabled>
            Seçin
          </option>
          {CONTACT_MESSAGE_TOPICS.map((topic) => (
            <option key={topic} value={topic}>
              {CONTACT_MESSAGE_TOPIC_LABELS[topic]}
            </option>
          ))}
        </select>
      </label>

      <label className="field">
        <span className="field-label">Ad soyad *</span>
        <input
          className="field-control"
          name="name"
          type="text"
          required
          minLength={2}
          maxLength={CONTACT_MESSAGE_NAME_MAX_LENGTH}
          autoComplete="name"
        />
      </label>

      <label className="field">
        <span className="field-label">E-posta *</span>
        <input
          className="field-control"
          name="email"
          type="email"
          required
          maxLength={254}
          autoComplete="email"
          aria-describedby="contact-email-help"
        />
        <small className="help-text" id="contact-email-help">
          Yanıtı bu adrese göndereceğiz.
        </small>
      </label>

      <label className="field">
        <span className="field-label">Mesajınız *</span>
        <textarea
          className="field-control"
          name="message"
          rows={7}
          required
          minLength={CONTACT_MESSAGE_BODY_MIN_LENGTH}
          maxLength={CONTACT_MESSAGE_BODY_MAX_LENGTH}
          aria-describedby="contact-message-help"
        />
        <small className="help-text" id="contact-message-help">
          Şifrenizi ve doğrulama kodlarınızı yazmayın. Varsa talep numaranızı ekleyin.
        </small>
      </label>

      <TurnstileSlot turnstile={turnstile} />

      <button className="btn btn-primary" type="submit" disabled={!ready || pending} data-testid="contact-submit">
        {pending ? 'Gönderiliyor…' : 'Gönder'}
      </button>
    </form>
  );
}

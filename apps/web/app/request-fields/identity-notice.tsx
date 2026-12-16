'use client';

import type { IdentityStatus } from './identity-check';

const CHECKING_TEXT = 'İletişim bilgileriniz kontrol ediliyor…';

type Props = {
  status: IdentityStatus;
  onRetry: () => void;
  onLogin: () => void | Promise<void>;
  onActivate: () => void | Promise<void>;
  activationSent: boolean;
  /**
   * What went wrong on the way off the contact step: parking the draft
   * (`DRAFT_*`), or asking for the activation link. Each has its own sentence;
   * "Tekrar dene" repeats the same road.
   */
  draftError: 'DRAFT_BUSY' | 'DRAFT_FAILED' | 'ACTIVATION_FAILED' | null;
  draftExists: boolean;
  onReplaceDraft: () => void;
  onKeepDraft: () => void;
  wrongAccount: boolean;
  /**
   * "Hesap değiştir": ends the session and returns to sign-in with the form
   * as the destination. A callback rather than a link because signing out is
   * a POST — the form wires it to a server action.
   */
  onChangeAccount: () => void | Promise<void>;
  busy: boolean;
};

export function IdentityNotice(p: Props) {
  if (p.wrongAccount) {
    return (
      <div className="notice cdash-notice-error identity-notice" role="alert" data-testid="identity-wrong-account">
        <span>Bu talebe devam etmek için iletişim bilgilerine bağlı hesabınızla giriş yapın.</span>
        <button type="button" className="btn btn-secondary" onClick={() => void p.onChangeAccount()} disabled={p.busy} data-testid="identity-change-account-cta">Hesap değiştir</button>
      </div>
    );
  }
  if (p.draftExists) {
    return (
      <div className="notice identity-notice" role="alertdialog" data-testid="identity-draft-exists">
        <span>Yeni taslağa geçerseniz önceki taslak silinir. Devam edilsin mi?</span>
        <div className="inline-actions">
          <button type="button" className="btn btn-primary" onClick={p.onReplaceDraft} disabled={p.busy}>Evet, geç</button>
          <button type="button" className="btn btn-secondary" onClick={p.onKeepDraft} disabled={p.busy}>Vazgeç</button>
        </div>
      </div>
    );
  }
  if (p.draftError) {
    return (
      <div className="notice cdash-notice-error identity-notice" role="alert" data-testid={p.draftError === 'ACTIVATION_FAILED' ? 'identity-error' : 'identity-draft-error'}>
        <span>
          {p.draftError === 'ACTIVATION_FAILED'
            ? 'İletişim bilgileri doğrulanamadı, tekrar deneyin.'
            : 'Taslak şu anda kaydedilemedi. Birkaç dakika sonra tekrar deneyin.'}
        </span>
        <button type="button" className="btn btn-secondary" onClick={p.onRetry} disabled={p.busy}>Tekrar dene</button>
      </div>
    );
  }
  switch (p.status) {
    case 'checking':
      return <p key="checking" className="help-text identity-checking" role="status" data-testid="identity-checking">{CHECKING_TEXT}</p>;
    case 'identity-conflict':
      return (
        <div className="notice cdash-notice-error identity-notice" role="alert" data-testid="identity-conflict">
          Bu telefon numarası ve e-posta iki farklı müşteri hesabına bağlı. Tek bir hesaba ait iletişim bilgileriyle devam edin.
        </div>
      );
    case 'login-required':
      return (
        <div className="notice identity-notice" role="alert" data-testid="identity-login-required">
          <span>Bu iletişim bilgileriyle bir hesabınız var. Talebinizi hesabınızla devam ettirmek için giriş yapın.</span>
          <button type="button" className="btn btn-primary" onClick={() => void p.onLogin()} disabled={p.busy} data-testid="identity-login-cta">Giriş yap</button>
        </div>
      );
    case 'activation-required':
      return (
        <div className="notice identity-notice" role="alert" data-testid="identity-activation-required">
          {p.activationSent ? (
            <>
              {/*
                True whatever came of the request. The API does not say whether
                a mail left (a recent one, the daily limit and a failed send all
                answer alike), so neither does this: it never claims "sent".
              */}
              <span data-testid="identity-activation-sent">
                İsteğiniz alındı. Hesabınıza kayıtlı e-posta adresine ulaşan en son etkinleştirme bağlantısını bu
                tarayıcıda açıp şifrenizi belirleyin; talebinize kaldığınız yerden devam edersiniz. Az önce bir bağlantı
                istendiyse yenisi gönderilmeyebilir, son bağlantınız geçerliliğini korur.
              </span>
              <button type="button" className="btn btn-secondary" onClick={() => void p.onActivate()} disabled={p.busy} data-testid="identity-activate-again">Yeniden iste</button>
            </>
          ) : (
            <>
              <span>Bu bilgilerle daha önce oluşturulmuş hesabınızı etkinleştirin.</span>
              <button type="button" className="btn btn-primary" onClick={() => void p.onActivate()} disabled={p.busy} data-testid="identity-activate-cta">Etkinleştirme bağlantısı gönder</button>
            </>
          )}
        </div>
      );
    case 'unavailable':
      return (
        <div className="notice cdash-notice-error identity-notice" role="alert" data-testid="identity-unavailable">
          Bu iletişim bilgileri müşteri talebi için kullanılamaz. Farklı bir telefon numarası veya e-posta girin.
        </div>
      );
    case 'error':
      return (
        <div className="notice cdash-notice-error identity-notice" role="alert" data-testid="identity-error">
          <span>İletişim bilgileri doğrulanamadı, tekrar deneyin.</span>
          <button type="button" className="btn btn-secondary" onClick={p.onRetry} disabled={p.busy}>Tekrar dene</button>
        </div>
      );
    default:
      // Nothing to say, but the checking line's room is kept. The check starts
      // on blur, so on the very press that leaves the field: a line appearing
      // then would push the control being pressed away before the release, and
      // the click would be lost. Same text, so it wraps to the same height.
      return <p key="room" className="help-text identity-checking is-room" aria-hidden="true">{CHECKING_TEXT}</p>;
  }
}

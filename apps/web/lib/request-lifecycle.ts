/**
 * What the customer's own request surfaces say while the request waits for
 * the customer's proof of their telephone number (REQ-UX-010).
 *
 * The wait itself is the API's word: `awaitingPhoneVerification` on the
 * customer projection, true only while the gate is on, the number is unproven
 * and nothing has moved the request yet. Nothing here derives it from the
 * status column, and nothing here decides what verifying does — the API
 * publishes or hands the request to an operator in its own flow. These
 * sentences only say which of the two it will be, chosen by the same
 * fail-closed policy read the request form uses.
 */

import { formatDateTime } from './request-formatters';

/** The heading the verify receipt and the card share. */
export const VERIFY_PHONE_TITLE = 'Telefonunuzu doğrulayın';

/** Anchor of the verification card on the request's own page. */
export const PHONE_VERIFICATION_ANCHOR = 'telefon-dogrulama';

// G-10 / PR-A: what happens next, without promising that anybody is there to
// receive it or that offers will come — a published request may have nobody
// able to answer.
const PUBLISH_AFTER_VERIFY =
  'Doğrulama tamamlandığında talebiniz yayına alınır ve 14 gün boyunca teklife açık kalır.';
const REVIEW_AFTER_VERIFY =
  'Doğrulama tamamlandığında talebiniz ön incelemeye alınır; onaylandıktan sonra yayına alınır ve 14 gün boyunca teklife açık kalır.';

/**
 * What happens once the number is proven. The review sentence is the promise
 * the platform can keep whatever the switch says, so it is the fallback.
 */
export function afterVerificationSentence(autoPublishEnabled: boolean): string {
  return autoPublishEnabled ? PUBLISH_AFTER_VERIFY : REVIEW_AFTER_VERIFY;
}

/** Display-only mask; the server never sends the full number back either. */
export function maskPhoneForDisplay(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 4) {
    return '***';
  }
  return `${digits.slice(0, 3)}${'*'.repeat(Math.max(digits.length - 5, 0))}${digits.slice(-2)}`;
}

/**
 * G-10 / PR-A: where a live request stands with the businesses that could
 * answer it, as the API read it for the owner (`reach.state` on
 * `GET /service-requests/my/:id`). Never a count or a name. Mirrors
 * `apps/api/src/modules/service-requests/request-reach.ts`.
 */
export type RequestReachState =
  | 'NOT_LIVE'
  | 'HAS_OFFERS'
  | 'NO_ELIGIBLE_PROVIDER'
  | 'NOTIFIED_NO_OFFER'
  | 'NO_NOTIFICATION_DELIVERED';

/** The slice of the customer's request these words are chosen from. */
export type RequestLifecycleView = {
  status: string;
  offersCount: number;
  submittedAt: string;
  expiredAt: string | null;
  awaitingPhoneVerification?: boolean;
  /** When the request went live; null while it has not. */
  approvedAt?: string | null;
  /** When an operator last moderated it; null on a request nobody moderated. */
  moderatedAt?: string | null;
  /** The standard reason, while REJECTED. */
  rejection?: { label: string; nextStep: string } | null;
  /** Only the single-request read carries it; absent reads as "unknown". */
  reach?: { state: RequestReachState } | null;
  /** The current round's offer window, from the single-request read. */
  currentRound?: { expiresAt: string | null } | null;
  /** A vitrin lead keeps the words of its own flow until it is released. */
  showcaseLead?: { releasedAt: string | null } | null;
};

/**
 * "Nobody can answer" says exactly what the API's NO_ELIGIBLE_PROVIDER means:
 * nobody can make an offer on this request now. It does not say nobody serves
 * the area or the service — a business there may have offered and withdrawn
 * (it cannot offer again in this round), and naming the district or the
 * service would turn that into "there is nobody here" (G-10 PR-A review).
 */
function nobodyCanAnswer(): string {
  return 'şu anda talebinize teklif verebilecek uygun bir hizmet veren bulunmuyor';
}

/** An APPROVED request that is not on the market right now (round not open, phone gate). */
const NOT_TAKING_OFFERS_TEXT = 'Talebiniz şu anda yeni teklif almıyor.';

/** A vitrin lead still reserved for its business: its own flow, its own words. */
function isHeldShowcaseLead(summary: RequestLifecycleView): boolean {
  return Boolean(summary.showcaseLead && !summary.showcaseLead.releasedAt);
}

/** What a live marketplace request says, by its reach, under "Talep özeti". */
function liveSummaryText(summary: RequestLifecycleView): string {
  const state = summary.reach?.state;

  if (state === 'HAS_OFFERS' || (state === undefined && summary.offersCount > 0)) {
    return 'Talebinize teklif geldi. Aşağıdaki kartlarda gelen teklifleri inceleyebilirsiniz.';
  }

  if (state === 'NO_ELIGIBLE_PROVIDER') {
    const until = summary.currentRound?.expiresAt;
    return `Talebiniz yayında, ancak ${nobodyCanAnswer()}. ${
      until
        ? `Talebiniz ${formatDateTime(until)} tarihine kadar yayında kalır;`
        : 'Talebiniz süresi dolana kadar yayında kalır;'
    } bu sürede uygun bir hizmet veren katılırsa talebinizi görüp teklif verebilir.`;
  }

  // SENT is the mail transport's acceptance, not a read receipt: "gönderildi",
  // never "ulaştı".
  if (state === 'NOTIFIED_NO_OFFER') {
    return 'Talebiniz yayında ve uygun hizmet verenlere yeni talep bildirimi gönderildi. Henüz teklif gelmedi; teklifler geldikçe bu sayfada görünür.';
  }

  if (state === 'NO_NOTIFICATION_DELIVERED') {
    return 'Talebiniz yayında. Uygun hizmet verenler talebinizi panellerinde görebilir ve teklif verebilir; teklifler geldikçe bu sayfada görünür.';
  }

  if (state === 'NOT_LIVE') {
    return NOT_TAKING_OFFERS_TEXT;
  }

  // Unknown (an older answer, or a reach that could not be read): nothing
  // claimed about who saw it.
  return 'Talebiniz yayında. Teklifler geldikçe bu sayfada görünür.';
}

const NO_SUMMARY_TEXT =
  'Bu talebe ait özet bilgileri görüntülenemiyor. Talebiniz başka bir hesaptan oluşturulmuş olabilir.';

/**
 * The one sentence under "Talep özeti" on the request's own page.
 *
 * A request waiting for the customer's proof has reached nobody yet and says
 * so; a request waiting for an operator is in review; everything from
 * APPROVED on keeps the sentence it always had.
 */
export function requestSummaryBody(
  summary: RequestLifecycleView | null,
  autoPublishEnabled: boolean,
): string {
  if (!summary) {
    return NO_SUMMARY_TEXT;
  }

  if (summary.awaitingPhoneVerification === true) {
    return `Talebiniz henüz hizmet verenlere iletilmedi. Devam etmesi için aşağıdan telefon numaranızı doğrulayın. ${afterVerificationSentence(autoPublishEnabled)}`;
  }

  if (summary.status === 'MATCHED') {
    return 'Bir teklifi kabul ettiniz. Talebiniz artık yeni teklif almıyor. Hizmet tamamlandığında aşağıdan işaretleyebilirsiniz.';
  }

  if (summary.status === 'COMPLETED') {
    return 'Bu talep tamamlandı olarak işaretlendi.';
  }

  // REL-002 Faz 3: the third automatic round failed; no new round opens on
  // its own.
  if (summary.status === 'MATCH_REVIEW') {
    return 'Talebiniz ekibimiz tarafından inceleniyor. Size dönüş yapacağız.';
  }

  // Neutral and factual: the window closed, and that is all it means. The
  // pointer to earlier offers is there only when there were some.
  if (summary.status === 'EXPIRED') {
    const closed = summary.expiredAt
      ? `Talebin geçerlilik süresi ${formatDateTime(summary.expiredAt)} tarihinde doldu. Talep artık yeni teklif almıyor`
      : 'Talebin geçerlilik süresi doldu. Talep artık yeni teklif almıyor';
    return summary.offersCount > 0 ? `${closed}; daha önce gelen teklifleri aşağıda görebilirsiniz.` : `${closed}.`;
  }

  // Waiting for an operator: it has not been forwarded to anybody yet either.
  if (summary.status === 'SUBMITTED' || summary.status === 'IN_REVIEW') {
    return 'Talebiniz ön incelemede. Onaylandıktan sonra yayına alınır; gelen teklifler bu sayfada görünür.';
  }

  if (summary.status === 'CANCELLED') {
    return 'Bu talep iptal edildi. Talep artık yeni teklif almıyor.';
  }

  if (summary.status === 'REJECTED') {
    // D3 / M-02: the standard reason and what to do next, the same two
    // sentences the e-mail carries.
    return summary.rejection
      ? `Talebiniz onaylanmadı ve teklif almıyor. Gerekçe: ${summary.rejection.label}. ${summary.rejection.nextStep}`
      : 'Talebiniz onaylanmadı ve teklif almıyor. Bilgileri düzelterek yeni bir talep oluşturabilir ya da destek ekibimize yazabilirsiniz.';
  }

  // A vitrin lead keeps the sentence its own flow always had (G-10 leaves
  // that flow alone).
  if (isHeldShowcaseLead(summary)) {
    return 'Talebiniz hizmet verenlere iletildi. Aşağıdaki kartlarda gelen teklifleri inceleyebilirsiniz.';
  }

  return liveSummaryText(summary);
}

export type RequestTimelineStep = {
  title: string;
  done: boolean;
  meta?: string | null;
};

/**
 * The "Süreç" rail. A request waiting for the customer's proof gets a
 * verification step in front of everything else, and — under instant
 * publish, where no operator follows — no review step at all, so the rail
 * never promises a review that will not happen.
 *
 * The second step is named by what really happened to the request, read off
 * the row's own timestamps: approved with nobody moderating it — born live on
 * a proven number, or published by the customer's own verification — is
 * "Yayına alındı", not a review that never took place. A request an operator
 * moderated, and every request still waiting for one, keeps "Ön inceleme".
 */
export function requestTimelineSteps(
  summary: RequestLifecycleView | null,
  autoPublishEnabled: boolean,
): RequestTimelineStep[] {
  const waiting = summary?.awaitingPhoneVerification === true;
  const publishedUnmoderated =
    Boolean(summary?.approvedAt) && summary?.moderatedAt === null;
  const reviewStep: RequestTimelineStep = {
    title: publishedUnmoderated ? 'Yayına alındı' : 'Ön inceleme',
    done: Boolean(summary && !waiting && summary.status !== 'SUBMITTED' && summary.status !== 'IN_REVIEW'),
  };

  return [
    { title: 'Talep alındı', done: true, meta: summary ? formatDateTime(summary.submittedAt) : null },
    ...(waiting ? [{ title: 'Telefon doğrulama', done: false, meta: 'Sizi bekliyor' }] : []),
    ...(waiting && autoPublishEnabled ? [] : [reviewStep]),
    {
      title: 'Teklif toplama',
      done: Boolean(summary && summary.offersCount > 0),
      meta: summary ? `${summary.offersCount} teklif` : null,
    },
    { title: 'Eşleşme', done: summary?.status === 'MATCHED' || summary?.status === 'COMPLETED' },
  ];
}

/**
 * The card's own paragraph. Required: the request goes nowhere without the
 * proof, and the sentence says where it goes with it. Optional: the invitation
 * it always was, with no claim that anything depends on it.
 */
export function phoneVerificationCardCopy({
  required,
  maskedPhone,
  autoPublishEnabled,
}: {
  required: boolean;
  maskedPhone: string;
  autoPublishEnabled: boolean;
}): string {
  if (required) {
    return `Talebinizin ilerlemesi için ${maskedPhone} numarasını doğrulamanız gerekiyor. ${afterVerificationSentence(autoPublishEnabled)}`;
  }

  return `${maskedPhone} numarasını doğrulayarak talebinizin bize doğru ulaştığını teyit edebilirsiniz. Doğrulama şu anda zorunlu değildir ve talebiniz normal şekilde ilerler.`;
}

const NO_OFFERS_NEUTRAL_TEXT = 'Teklifler geldikçe burada görüntülenecektir.';

/**
 * The sentence under "Henüz teklif gelmedi". A request nobody has been shown
 * yet must not say it reached them: while it waits for the customer's proof
 * it says so, while it waits for an operator it says that. G-10 / PR-A: a live
 * request says what its reach really is — never "ulaştı", which no fact on
 * this platform can back — and a closed one says it is closed. `null` — no
 * summary — claims nothing.
 */
export function noOffersYetText(summary: RequestLifecycleView | null): string {
  if (!summary) {
    return NO_OFFERS_NEUTRAL_TEXT;
  }

  if (summary.awaitingPhoneVerification === true) {
    return 'Talebiniz henüz hizmet verenlere iletilmedi. Telefonunuzu doğruladıktan sonra gelen teklifler burada görüntülenir.';
  }

  if (summary.status === 'SUBMITTED' || summary.status === 'IN_REVIEW') {
    return 'Talebiniz ön incelemede. Onay sonrasında gelen teklifler burada görüntülenir.';
  }

  if (summary.status === 'EXPIRED') {
    return 'Talebin süresi doldu ve artık teklif almıyor.';
  }

  if (summary.status === 'MATCH_REVIEW') {
    return 'Talebiniz ekibimiz tarafından inceleniyor; bu sırada yeni teklif alınmıyor.';
  }

  if (summary.status === 'CANCELLED') {
    return 'Bu talep iptal edildi ve artık teklif almıyor.';
  }

  if (summary.status === 'REJECTED') {
    return 'Bu talep onaylanmadı ve teklif almıyor.';
  }

  if (summary.status === 'APPROVED' && isHeldShowcaseLead(summary)) {
    return 'Talebiniz hizmet verenlere ulaştı. Teklifler geldikçe burada görüntülenecektir.';
  }

  if (summary.status === 'APPROVED') {
    switch (summary.reach?.state) {
      case 'NO_ELIGIBLE_PROVIDER':
        return `${capitalizeTr(nobodyCanAnswer())}. Uygun bir hizmet veren katılıp teklif verirse burada görüntülenir.`;
      case 'NOT_LIVE':
        return NOT_TAKING_OFFERS_TEXT;
      case 'NOTIFIED_NO_OFFER':
        return 'Uygun hizmet verenlere yeni talep bildirimi gönderildi. Teklifler geldikçe burada görüntülenecektir.';
      case 'NO_NOTIFICATION_DELIVERED':
        return 'Uygun hizmet verenler talebinizi panellerinde görebilir. Teklifler geldikçe burada görüntülenecektir.';
      default:
        return NO_OFFERS_NEUTRAL_TEXT;
    }
  }

  return NO_OFFERS_NEUTRAL_TEXT;
}

/**
 * The success screen's sentence for a request that went live at once.
 * Whether anybody can answer is the API's word (`reach.state`); the number is
 * never shown. The window is the offer period, not a promise of offers.
 */
export function publishedReceiptText(summary: RequestLifecycleView): string {
  const state = summary.reach?.state;

  if (state === 'NO_ELIGIBLE_PROVIDER') {
    return `${capitalizeTr(nobodyCanAnswer())}. Talebiniz 14 gün boyunca yayında kalır; bu sürede uygun bir hizmet veren katılırsa talebinizi görüp teklif verebilir.`;
  }

  // Only a state that proved somebody can answer says so.
  if (state === 'NO_NOTIFICATION_DELIVERED' || state === 'NOTIFIED_NO_OFFER' || state === 'HAS_OFFERS') {
    return 'Uygun hizmet verenler talebinizi panellerinde görebilir ve teklif verebilir. Talebiniz 14 gün boyunca teklife açık kalır.';
  }

  return 'Talebiniz yayında ve 14 gün boyunca teklife açık kalır.';
}

function capitalizeTr(value: string): string {
  return value ? value.charAt(0).toLocaleUpperCase('tr-TR') + value.slice(1) : value;
}

/**
 * The notice after the customer's own cancellation. The businesses that made
 * an offer are told by an outbox that runs after the cancel commits, so the
 * sentence says they *will be* told — and says nothing about businesses at all
 * when nobody made an offer.
 */
export function cancelledOutcomeText(hadOffers: boolean): string {
  return hadOffers
    ? 'Talebiniz iptal edildi. Teklif veren hizmet verenler bilgilendirilecek.'
    : 'Talebiniz iptal edildi. Talep artık teklif almıyor.';
}

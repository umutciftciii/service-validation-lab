import { describe, expect, it } from 'vitest';
import {
  afterVerificationSentence,
  cancelledOutcomeText,
  noOffersYetText,
  publishedReceiptText,
  type RequestReachState,
  phoneVerificationCardCopy,
  requestSummaryBody,
  requestTimelineSteps,
} from '../lib/request-lifecycle';

/**
 * The request detail's own words while the request waits for the customer's
 * proof of their telephone number — and, just as important, its words when it
 * does not.
 *
 * `awaitingPhoneVerification` is the API's explicit signal; nothing here reads
 * it out of the status column. The publish-or-review sentence follows the
 * same fail-closed policy read the request form uses.
 */

const base = {
  status: 'SUBMITTED',
  offersCount: 0,
  submittedAt: '2026-09-17T10:00:00.000Z',
  expiredAt: null,
  awaitingPhoneVerification: false,
};

const waiting = { ...base, awaitingPhoneVerification: true };

function titles(steps: ReturnType<typeof requestTimelineSteps>) {
  return steps.map((step) => step.title);
}

describe('the summary sentence', () => {
  it('says the request has not reached anybody yet while it waits for the customer', () => {
    const text = requestSummaryBody(waiting, true).toLowerCase();
    expect(text).toContain('henüz hizmet verenlere iletilmedi');
    expect(text).toContain('doğrula');
    expect(text).not.toContain('iletildi.');
    expect(text).not.toContain('ön incele');
  });

  it('names the review after verification when instant publish is off', () => {
    const text = requestSummaryBody(waiting, false).toLowerCase();
    expect(text).toContain('henüz hizmet verenlere iletilmedi');
    expect(text).toContain('ön incelemeye alınır');
  });

  it('keeps a SUBMITTED request that is not waiting on the customer in review wording', () => {
    const text = requestSummaryBody(base, true).toLowerCase();
    expect(text).toContain('ön inceleme');
    expect(text).not.toContain('doğrula');
    expect(text).not.toContain('iletildi.');
  });

});

/**
 * G-10 / PR-A: a live request's words follow its real reach. Nothing says
 * "iletildi" or "ulaştı" about a marketplace request — no fact on the
 * platform backs a delivery or a read — and nothing quotes a count.
 */
const live = (state?: RequestReachState, extra: Record<string, unknown> = {}) => ({
  ...base,
  status: 'APPROVED',
  ...(state ? { reach: { state } } : {}),
  ...extra,
});
const DELIVERY_CLAIMS = ['iletildi', 'ulaştı', 'yolda'];
const ALL_LIVE_STATES: (RequestReachState | undefined)[] = [
  'NOT_LIVE',
  'HAS_OFFERS',
  'NO_ELIGIBLE_PROVIDER',
  'NOTIFIED_NO_OFFER',
  'NO_NOTIFICATION_DELIVERED',
  undefined,
];

describe('the summary sentence of a live request (G-10)', () => {
  it('never claims delivery, whatever the reach', () => {
    for (const state of ALL_LIVE_STATES) {
      const text = requestSummaryBody(live(state), false);
      for (const claim of DELIVERY_CLAIMS) expect(text).not.toContain(claim);
      expect(text).not.toMatch(/\d+ (hizmet veren|uzman|işletme)/);
    }
  });

  it('says plainly when nobody can answer, with the window it stays open for', () => {
    const text = requestSummaryBody(
      live('NO_ELIGIBLE_PROVIDER', { currentRound: { expiresAt: '2026-11-22T10:00:00.000Z' } }),
      false,
    );
    expect(text).toContain('şu anda talebinize teklif verebilecek uygun bir hizmet veren bulunmuyor');
    expect(text).toContain('tarihine kadar yayında kalır');
  });

  it('never words "nobody can answer" as "nobody serves this area or service"', () => {
    // NO_ELIGIBLE_PROVIDER also covers a business in the area that offered
    // and withdrew (it cannot offer again this round): the sentence must stay
    // true for it, so it names neither the district nor the service.
    const extra = { district: 'Kadıköy', deliveryMode: 'ON_SITE' };
    const texts = [
      requestSummaryBody(live('NO_ELIGIBLE_PROVIDER', extra), false),
      noOffersYetText(live('NO_ELIGIBLE_PROVIDER', extra)),
      publishedReceiptText(live('NO_ELIGIBLE_PROVIDER', extra)),
    ];
    for (const text of texts) {
      expect(text).toMatch(/[Şş]u anda talebinize teklif verebilecek uygun bir hizmet veren bulunmuyor/);
      expect(text).not.toContain('Kadıköy');
      expect(text).not.toContain('bölge');
      expect(text).not.toContain('bu hizmet için');
    }
  });

  it('says an APPROVED request off the market right now is not taking offers, without "yayında"', () => {
    expect(requestSummaryBody(live('NOT_LIVE'), false)).toBe('Talebiniz şu anda yeni teklif almıyor.');
    expect(noOffersYetText(live('NOT_LIVE'))).toBe('Talebiniz şu anda yeni teklif almıyor.');
  });

  it('promises no delivery and no offers before publication either', () => {
    for (const autoPublish of [true, false]) {
      const sentence = afterVerificationSentence(autoPublish);
      expect(sentence).not.toContain('iletilir');
      expect(sentence).not.toContain('teklif alır');
      expect(sentence).toContain('teklife açık kalır');
    }
    const review = requestSummaryBody(base, false);
    expect(review).not.toContain('iletilir');
    expect(review).not.toContain('bölgenizdeki');
  });

  it('says a notification was sent — not received — once one was', () => {
    const text = requestSummaryBody(live('NOTIFIED_NO_OFFER'), false);
    expect(text).toContain('yeni talep bildirimi gönderildi');
    expect(text).toContain('Henüz teklif gelmedi');
  });

  it('claims no notification while none was sent (pending, failed, or a late joiner)', () => {
    const text = requestSummaryBody(live('NO_NOTIFICATION_DELIVERED'), false);
    expect(text).not.toContain('bildirim');
    expect(text).toContain('panellerinde görebilir');
  });

  it('points at the offers once somebody answered', () => {
    expect(requestSummaryBody(live('HAS_OFFERS', { offersCount: 2 }), false)).toContain('Talebinize teklif geldi');
  });

  it('keeps a held vitrin lead on the words its own flow always had', () => {
    expect(
      requestSummaryBody(live('NOT_LIVE', { showcaseLead: { releasedAt: null } }), false),
    ).toBe('Talebiniz hizmet verenlere iletildi. Aşağıdaki kartlarda gelen teklifleri inceleyebilirsiniz.');
    // Released to the market, it is an ordinary request again.
    expect(
      requestSummaryBody(live('NO_ELIGIBLE_PROVIDER', { showcaseLead: { releasedAt: '2026-11-01T00:00:00.000Z' } }), false),
    ).toContain('uygun bir hizmet veren bulunmuyor');
  });

  it('words closed requests as closed, and mentions earlier offers only when there were some', () => {
    const expired = { ...base, status: 'EXPIRED', expiredAt: '2026-11-01T10:00:00.000Z' };
    expect(requestSummaryBody(expired, false)).not.toContain('daha önce gelen teklifleri');
    expect(requestSummaryBody({ ...expired, offersCount: 1 }, false)).toContain('daha önce gelen teklifleri');
    expect(requestSummaryBody({ ...base, status: 'CANCELLED' }, false)).toContain('iptal edildi');
    // D3: the standard reason and the next step when there is one, and no
    // invented reason when there is none.
    expect(requestSummaryBody({ ...base, status: 'REJECTED' }, false)).toContain('onaylanmadı');
    expect(requestSummaryBody({ ...base, status: 'REJECTED' }, false)).not.toContain('Gerekçe');
    expect(
      requestSummaryBody(
        { ...base, status: 'REJECTED', rejection: { label: 'Yanlış hizmet', nextStep: 'Doğrusunu seçin.' } },
        false,
      ),
    ).toBe('Talebiniz onaylanmadı ve teklif almıyor. Gerekçe: Yanlış hizmet. Doğrusunu seçin.');
  });
});

describe('the timeline', () => {
  it('shows a pending verification step and no review step under instant publish', () => {
    const steps = requestTimelineSteps(waiting, true);
    expect(titles(steps)).toEqual(['Talep alındı', 'Telefon doğrulama', 'Teklif toplama', 'Eşleşme']);
    expect(steps[1]).toMatchObject({ done: false, meta: 'Sizi bekliyor' });
    expect(steps[0]!.done).toBe(true);
  });

  it('puts the review after the verification when instant publish is off', () => {
    const steps = requestTimelineSteps(waiting, false);
    expect(titles(steps)).toEqual([
      'Talep alındı',
      'Telefon doğrulama',
      'Ön inceleme',
      'Teklif toplama',
      'Eşleşme',
    ]);
    expect(steps[1]!.done).toBe(false);
    expect(steps[2]!.done).toBe(false);
  });

  it('is unchanged for a request that is not waiting on the customer', () => {
    expect(titles(requestTimelineSteps(base, true))).toEqual([
      'Talep alındı',
      'Ön inceleme',
      'Teklif toplama',
      'Eşleşme',
    ]);
    const approved = requestTimelineSteps({ ...base, status: 'APPROVED', offersCount: 2 }, true);
    expect(approved[1]).toMatchObject({ title: 'Ön inceleme', done: true });
    expect(approved[2]).toMatchObject({ title: 'Teklif toplama', done: true, meta: '2 teklif' });
    expect(approved[3]).toMatchObject({ title: 'Eşleşme', done: false });
  });

  it('names the publication, not a review, on a request that went live with nobody moderating it', () => {
    // Born live on the account's proven number, or published by the customer's
    // own verification: approved, never moderated.
    const bornLive = requestTimelineSteps(
      { ...base, status: 'APPROVED', approvedAt: '2026-09-17T10:00:00.000Z', moderatedAt: null },
      true,
    );
    expect(titles(bornLive)).toEqual(['Talep alındı', 'Yayına alındı', 'Teklif toplama', 'Eşleşme']);
    expect(bornLive[1]!.done).toBe(true);

    // The same wording with the switch off: it is the row that says so, not the policy.
    expect(
      requestTimelineSteps(
        { ...base, status: 'APPROVED', approvedAt: '2026-09-17T10:00:00.000Z', moderatedAt: null },
        false,
      )[1]!.title,
    ).toBe('Yayına alındı');
  });

  it('keeps the review step for a request an operator moderated', () => {
    const moderated = requestTimelineSteps(
      {
        ...base,
        status: 'APPROVED',
        approvedAt: '2026-09-17T10:00:00.000Z',
        moderatedAt: '2026-09-17T10:00:00.000Z',
      },
      true,
    );
    expect(moderated[1]).toMatchObject({ title: 'Ön inceleme', done: true });
    // Older answers without the two timestamps read as they always did.
    expect(requestTimelineSteps({ ...base, status: 'APPROVED' }, true)[1]).toMatchObject({
      title: 'Ön inceleme',
      done: true,
    });
  });

  it('renders placeholders and nothing done when the summary is missing', () => {
    const steps = requestTimelineSteps(null, true);
    expect(titles(steps)).toEqual(['Talep alındı', 'Ön inceleme', 'Teklif toplama', 'Eşleşme']);
    expect(steps.every((step) => step.done === (step.title === 'Talep alındı'))).toBe(true);
  });
});

describe('the verification card', () => {
  it('demands the proof, and says what it leads to, when the request waits for it', () => {
    const on = phoneVerificationCardCopy({ required: true, maskedPhone: '905*******01', autoPublishEnabled: true });
    expect(on).toContain('905*******01');
    expect(on).toContain('gerekiyor');
    expect(on).toContain(afterVerificationSentence(true));
    expect(on).not.toContain('zorunlu değildir');

    const off = phoneVerificationCardCopy({ required: true, maskedPhone: '905*******01', autoPublishEnabled: false });
    expect(off).toContain(afterVerificationSentence(false));
  });

  it('only invites while verification changes nothing', () => {
    const copy = phoneVerificationCardCopy({ required: false, maskedPhone: '905*******01', autoPublishEnabled: true });
    expect(copy).toContain('zorunlu değildir');
    expect(copy).not.toContain('gerekiyor');
  });
});

describe('the empty offers box', () => {
  it('does not claim the request reached anybody while it waits for the customer', () => {
    const text = noOffersYetText(waiting).toLowerCase();
    expect(text).not.toContain('ulaştı');
    expect(text).toContain('doğrula');
  });

  it('names the review for a request waiting on an operator', () => {
    const text = noOffersYetText(base).toLowerCase();
    expect(text).not.toContain('ulaştı');
    expect(text).toContain('ön inceleme');
  });

  it('claims no delivery for a live request, whatever its reach (G-10)', () => {
    for (const state of ALL_LIVE_STATES) {
      const text = noOffersYetText(live(state));
      for (const claim of DELIVERY_CLAIMS) expect(text).not.toContain(claim);
    }
    expect(noOffersYetText(live('NO_ELIGIBLE_PROVIDER'))).toContain('uygun bir hizmet veren bulunmuyor');
    expect(noOffersYetText(live('NOTIFIED_NO_OFFER'))).toContain('bildirimi gönderildi');
    expect(noOffersYetText(live('NO_NOTIFICATION_DELIVERED'))).not.toContain('bildirim');
    expect(noOffersYetText(live())).toBe('Teklifler geldikçe burada görüntülenecektir.');
    expect(noOffersYetText(null)).toBe('Teklifler geldikçe burada görüntülenecektir.');
  });

  it('says a closed request is closed instead of promising offers', () => {
    expect(noOffersYetText({ ...base, status: 'EXPIRED' })).toContain('süresi doldu');
    expect(noOffersYetText({ ...base, status: 'MATCH_REVIEW' })).toContain('yeni teklif alınmıyor');
    expect(noOffersYetText({ ...base, status: 'CANCELLED' })).toContain('iptal edildi');
    expect(noOffersYetText({ ...base, status: 'REJECTED' })).toContain('onaylanmadı');
    for (const status of ['EXPIRED', 'MATCH_REVIEW', 'CANCELLED', 'REJECTED']) {
      expect(noOffersYetText({ ...base, status })).not.toContain('ulaştı');
      expect(noOffersYetText({ ...base, status })).not.toContain('geldikçe');
    }
  });

  it('keeps a held vitrin lead on the sentence its own flow always had', () => {
    expect(noOffersYetText(live('NOT_LIVE', { showcaseLead: { releasedAt: null } }))).toBe(
      'Talebiniz hizmet verenlere ulaştı. Teklifler geldikçe burada görüntülenecektir.',
    );
  });
});

describe('the success receipt of a published request (G-10)', () => {
  it('says nobody can answer when that is the reach, and never quotes a count', () => {
    expect(publishedReceiptText(live('NO_ELIGIBLE_PROVIDER'))).toContain('uygun bir hizmet veren bulunmuyor');
    for (const state of ALL_LIVE_STATES) {
      const text = publishedReceiptText(live(state));
      for (const claim of DELIVERY_CLAIMS) expect(text).not.toContain(claim);
      expect(text).not.toContain('Bölgenizdeki');
    }
    expect(publishedReceiptText(live('NO_NOTIFICATION_DELIVERED'))).toContain('panellerinde görebilir');
    expect(publishedReceiptText(live('NOTIFIED_NO_OFFER'))).toContain('panellerinde görebilir');
    // Unknown or not live: nothing claimed about who can see it.
    for (const state of ['NOT_LIVE', undefined] as const) {
      expect(publishedReceiptText(live(state))).toBe('Talebiniz yayında ve 14 gün boyunca teklife açık kalır.');
    }
  });
});

describe('the cancel notice (G-10)', () => {
  it('mentions the businesses only when somebody had made an offer, and as a future notice', () => {
    expect(cancelledOutcomeText(true)).toBe('Talebiniz iptal edildi. Teklif veren hizmet verenler bilgilendirilecek.');
    expect(cancelledOutcomeText(false)).toBe('Talebiniz iptal edildi. Talep artık teklif almıyor.');
    expect(cancelledOutcomeText(false)).not.toContain('hizmet veren');
  });
});

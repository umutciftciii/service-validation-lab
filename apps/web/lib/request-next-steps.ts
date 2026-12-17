/**
 * What the marketplace request form says happens next — decided by the
 * instant-publish switch, read from the API on every page load.
 *
 * Every sentence here is fixed wording; the switch only chooses between them. The
 * form has no say in what the API does with the request: this is a description
 * of the platform's rule, not a control over it.
 */

export const NEXT_STEPS_TITLE = 'Sırada ne var?';

const REVIEW_SENTENCE =
  'Talebiniz ön incelemeden geçtikten sonra yayına alınır ve 14 gün boyunca teklife açık kalır. Bölgenizde uygun, onaylı hizmet veren varsa talebiniz onlara iletilir; yoksa bunu talep sayfanızda görürsünüz.';
const INSTANT_SENTENCE =
  'Talebiniz hemen yayına alınır ve 14 gün boyunca teklife açık kalır. Bölgenizde uygun, onaylı hizmet veren varsa talebiniz onlara iletilir; yoksa bunu talep sayfanızda görürsünüz.';

export function nextStepsNoteText(autoPublishEnabled: boolean): string {
  return autoPublishEnabled ? INSTANT_SENTENCE : REVIEW_SENTENCE;
}

/*
 * The sentence under the form's heading, for a category with no description
 * of its own. It answers the same question as the note — what happens after
 * the form is sent — so it follows the same switch: the review wording names
 * an operator, and with instant publish on there is none.
 */
const REVIEW_INTRO =
  'Soruları yanıtla; talebin ön incelemeden geçtikten sonra bölgendeki onaylı hizmet verenlerin tekliflerine açılır.';
const INSTANT_INTRO = 'Soruları yanıtla; talebin bölgendeki uygun hizmet verenlerin tekliflerine açılır.';

export function requestFormIntroText(autoPublishEnabled: boolean): string {
  return autoPublishEnabled ? INSTANT_INTRO : REVIEW_INTRO;
}

/*
 * The home page's two static claims about a review (REQ-UX-011): the trust
 * card and the hero's floating card. Both answer "who looks at my request?",
 * so both follow the switch the way the form's note does: with instant
 * publish on there is no operator to promise, and the page says the request
 * reaches approved providers and collects offers instead. The review pair is
 * the original wording, kept word for word for the off / unreadable case.
 */
export type LandingPublishCopy = {
  trustCard: { title: string; desc: string };
  heroCard: { label: string; value: string };
};

const REVIEW_LANDING: LandingPublishCopy = {
  trustCard: {
    title: 'Admin ön inceleme',
    desc: 'Talepler yayına alınmadan önce inceleme süreçlerinden geçer.',
  },
  heroCard: { label: 'Ön inceleme', value: 'Her talep' },
};

const INSTANT_LANDING: LandingPublishCopy = {
  trustCard: {
    title: 'Onaylı hizmet verenlere iletim',
    desc: 'Talebini yalnız bölgendeki uygun ve onaylı hizmet verenler görür ve teklif verebilir.',
  },
  heroCard: { label: 'Onaylı hizmet verenler', value: 'Her talep' },
};

export function landingPublishCopy(autoPublishEnabled: boolean): LandingPublishCopy {
  return autoPublishEnabled ? INSTANT_LANDING : REVIEW_LANDING;
}

/**
 * Reads `GET /marketplace-publish-policy`'s body as the one boolean it carries.
 *
 * Fail-closed: only the documented shape with a literal `true` is "on". A
 * missing body, a different shape, a string that spells true — all of them are
 * "off", because the review sentence is the promise the platform can keep no
 * matter what the switch says, and the instant sentence is not.
 */
export function readMarketplacePublishPolicy(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  return (body as { autoPublishEnabled?: unknown }).autoPublishEnabled === true;
}

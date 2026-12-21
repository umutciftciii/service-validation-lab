import type { CustomerServiceRequest, ShowcaseProviderLead } from './api';
import type { ProviderIncident } from './provider-incidents';

/**
 * What the bell in each panel lists (U-11): the things waiting on the person
 * right now, each counted from the list its own screen shows.
 *
 * It is not a history of sent messages and stores nothing, so it has no
 * "read" state of its own — an entry leaves when the thing it names is done.
 * A list that could not be read contributes no entry, and `unavailable` lets
 * the panel say so instead of claiming that nothing waits.
 */
export type PanelAlert = {
  key: string;
  text: string;
  href: string;
  count: number;
};

const OPEN_FOR_OFFERS = 'APPROVED';

export function customerAlerts(input: {
  requests: CustomerServiceRequest[] | null;
  unreadMessages: number | null;
}): PanelAlert[] {
  const requests = input.requests ?? [];
  const alerts: PanelAlert[] = [];

  const unread = input.unreadMessages ?? 0;
  if (unread > 0) {
    alerts.push({ key: 'messages', text: `${unread} okunmamış mesajınız var`, href: '/mesajlar', count: unread });
  }

  // Offers that wait for a decision, not every offer the request ever had: one
  // from a match that failed stays on the request as history.
  const waiting = (request: CustomerServiceRequest) => request.pendingOffersCount ?? request.offersCount;
  const withOffers = requests.filter((request) => request.status === OPEN_FOR_OFFERS && waiting(request) > 0);
  const [onlyOffer] = withOffers;
  if (onlyOffer) {
    alerts.push({
      key: 'offers',
      text:
        withOffers.length === 1
          ? `${onlyOffer.category.name} talebiniz ${waiting(onlyOffer)} teklif aldı`
          : `${withOffers.length} talebinizde teklif var`,
      href: withOffers.length === 1 ? `/requests/${onlyOffer.id}/offers` : '/requests/offers',
      count: withOffers.length,
    });
  }

  const phone = requests.filter((request) => request.awaitingPhoneVerification === true);
  if (phone.length > 0) {
    alerts.push({
      key: 'phone',
      text: `${phone.length} talebiniz telefon doğrulaması bekliyor`,
      href: '/requests/my',
      count: phone.length,
    });
  }

  for (const request of requests) {
    const lead = request.showcaseLead;
    if (lead && lead.fallbackAskedAt && !lead.fallbackDecision && lead.status === 'BREACHED') {
      alerts.push({
        key: `lead-${lead.id}`,
        text: `${request.category.name} vitrin talebiniz için kararınız bekleniyor`,
        href: `/requests/${request.id}/vitrin-karar`,
        count: 1,
      });
    }
  }

  return alerts;
}

export function providerAlerts(input: {
  providerId: string | null;
  unreadMessages: number | null;
  leads: ShowcaseProviderLead[] | null;
  incidents: ProviderIncident[] | null;
}): PanelAlert[] {
  const alerts: PanelAlert[] = [];

  const unread = input.unreadMessages ?? 0;
  if (unread > 0) {
    alerts.push({ key: 'messages', text: `${unread} okunmamış mesajınız var`, href: '/mesajlar', count: unread });
  }
  if (!input.providerId) return alerts;

  const open = (input.leads ?? []).filter((lead) => lead.status === 'OPEN' && !lead.request.matchEnded);
  if (open.length > 0) {
    alerts.push({
      key: 'leads',
      text: `${open.length} vitrin talebi yanıtınızı bekliyor`,
      href: `/providers/${input.providerId}/vitrin/talepler`,
      count: open.length,
    });
  }

  const incidents = (input.incidents ?? []).filter((incident) => incident.canRespond);
  if (incidents.length > 0) {
    alerts.push({
      key: 'incidents',
      text: `${incidents.length} aksaklık kaydı yanıtınızı bekliyor`,
      href: `/providers/${input.providerId}/aksakliklar`,
      count: incidents.length,
    });
  }

  return alerts;
}

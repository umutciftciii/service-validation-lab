import { redirect } from 'next/navigation';
import { formatDateTime, getCurrentUser, statusLabel } from '../../../lib/api';
import { matchesSearch, readSearchTerm } from '../../../lib/panel-search';
import { privatePageMetadata } from '../../../lib/seo-metadata';
import { PanelSearchResults, type PanelSearchHit } from '../../panel-search-results';
import { CustomerShell } from '../customer-shell';
import { loadCustomerOffers, loadCustomerRequests } from '../customer-panel-data';

export const metadata = privatePageMetadata('Panelde ara');

type SearchPageProps = { searchParams: Promise<{ q?: string | string[] }> };

/**
 * The customer's search (U-11): their own requests and the offers on them, the
 * business's name included. Both lists are the ones the sidebar's screens show.
 */
export default async function CustomerSearchPage({ searchParams }: SearchPageProps) {
  const user = await getCurrentUser();
  if (!user || user.role !== 'CUSTOMER') {
    redirect('/login?redirectTo=/requests/ara');
  }

  const term = readSearchTerm((await searchParams).q);
  const requests = term ? await loadCustomerRequests() : [];
  const offers = term ? await loadCustomerOffers(requests) : [];

  const requestHits: PanelSearchHit[] = requests
    .filter((request) =>
      matchesSearch(term, [
        request.category.name,
        request.requestNumber,
        request.city,
        request.district,
        request.neighborhood,
        statusLabel(request.status),
      ]),
    )
    .map((request) => ({
      key: request.id,
      href: `/requests/${request.id}/offers`,
      title: request.category.name,
      meta: [
        request.requestNumber ?? `#${request.id.slice(-6).toUpperCase()}`,
        [request.city, request.district].filter(Boolean).join('/'),
        formatDateTime(request.submittedAt),
      ]
        .filter(Boolean)
        .join(' · '),
      status: statusLabel(request.status),
    }));

  const offerHits: PanelSearchHit[] = offers
    .filter(({ offer, request }) =>
      matchesSearch(term, [
        offer.provider.businessName,
        offer.offerNumber,
        request.category.name,
        request.requestNumber,
        statusLabel(offer.status),
      ]),
    )
    .map(({ offer, request }) => ({
      key: offer.id,
      href: `/requests/${request.id}/offers/${offer.id}`,
      title: offer.provider.businessName,
      meta: [request.category.name, request.requestNumber, formatDateTime(offer.submittedAt)]
        .filter(Boolean)
        .join(' · '),
      status: statusLabel(offer.status),
    }));

  return (
    <CustomerShell user={user} active="search">
      <PanelSearchResults
        prefix="cdash"
        action="/requests/ara"
        term={term}
        hint="Taleplerinizde ve gelen tekliflerde hizmet, işletme adı, konum ya da numarayla arayabilirsiniz."
        groups={[
          { key: 'requests', title: 'Talepler', hits: requestHits },
          { key: 'offers', title: 'Teklifler', hits: offerHits },
        ]}
      />
    </CustomerShell>
  );
}

import { redirect } from 'next/navigation';
import {
  apiFetch,
  fetchOrNotFound,
  formatDateTime,
  getCurrentUser,
  type ProviderOffer,
  type ProviderProfile,
  type ProviderRequestListItem,
} from '../../../../lib/api';
import { matchesSearch, readSearchTerm } from '../../../../lib/panel-search';
import { privatePageMetadata } from '../../../../lib/seo-metadata';
import { PanelSearchResults, type PanelSearchHit } from '../../../panel-search-results';
import { readCreditBalance, readListOrNull } from '../../provider-data';
import { ProviderShell } from '../../provider-shell';
import { providerOfferStatusLabel } from '../../provider-ui';

export const metadata = privatePageMetadata('Panelde ara');

type SearchPageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ q?: string | string[] }>;
};

/**
 * The business's search (U-11): the open requests it may see and the offers it
 * sent. Both come from the API routes their own screens read, so the search
 * cannot show a request the matching rules hide.
 */
export default async function ProviderSearchPage({ params, searchParams }: SearchPageProps) {
  const { id } = await params;
  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?redirectTo=/providers/${id}/ara`);
  }

  const term = readSearchTerm((await searchParams).q);
  const [provider, creditBalance] = await Promise.all([
    fetchOrNotFound(() => apiFetch<ProviderProfile>(`/providers/${id}`)),
    readCreditBalance(id),
  ]);

  // Only an approved business has a list of open requests; for any other the
  // API refuses the question, which is not a failure to report here.
  const approved = provider.status === 'APPROVED';
  const [requests, offers] = term
    ? await Promise.all([
        approved ? readListOrNull<ProviderRequestListItem>(`/providers/${id}/requests`) : [],
        readListOrNull<ProviderOffer>(`/providers/${id}/offers`),
      ])
    : [[], []];

  const requestHits: PanelSearchHit[] | null =
    requests
      ?.filter((request) =>
        matchesSearch(term, [
          request.requestNumber,
          request.category.name,
          request.city,
          request.district,
          request.neighborhood,
        ]),
      )
      .map((request) => ({
        key: request.id,
        href: `/providers/${id}/requests/${request.id}`,
        title: request.category.name,
        meta: [request.requestNumber, [request.city, request.district, request.neighborhood].filter(Boolean).join(' / ')]
          .filter(Boolean)
          .join(' · '),
        status: 'Teklife açık',
      })) ?? null;

  const offerHits: PanelSearchHit[] | null =
    offers
      ?.filter((offer) =>
        matchesSearch(term, [
          offer.offerNumber,
          offer.request.requestNumber,
          offer.request.category.name,
          offer.request.city,
          offer.request.district,
          providerOfferStatusLabel(offer.status),
        ]),
      )
      .map((offer) => ({
        key: offer.id,
        href: `/providers/${id}/offers/${offer.id}`,
        title: offer.request.category.name,
        meta: [offer.offerNumber, offer.request.requestNumber, formatDateTime(offer.submittedAt)]
          .filter(Boolean)
          .join(' · '),
        status: providerOfferStatusLabel(offer.status),
      })) ?? null;

  return (
    <ProviderShell
      user={user}
      providerId={provider.id}
      businessName={provider.businessName}
      active="search"
      creditBalance={creditBalance}
      status={provider.status}
    >
      <PanelSearchResults
        prefix="pdash"
        action={`/providers/${id}/ara`}
        term={term}
        hint="Uygun taleplerde ve gönderdiğiniz tekliflerde hizmet, konum ya da referans numarasıyla arayabilirsiniz."
        groups={[
          { key: 'requests', title: 'Uygun talepler', hits: requestHits },
          { key: 'offers', title: 'Tekliflerim', hits: offerHits },
        ]}
      />
    </ProviderShell>
  );
}

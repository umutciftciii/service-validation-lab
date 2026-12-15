import {
  ProviderStatus,
  ServiceCategoryStatus,
  ServiceRequestStatus,
  type Prisma,
  type RequestDeliveryMode,
} from '@prisma/client';
import { matchesRequestLocation, phoneVerifiedRequestFilter } from '../../common/provider-request-matching';

/**
 * The audience of one or many live requests: the providers who may see each
 * one in their discovery list and receive its "new request" mail.
 *
 * G-10 PR-B: one implementation for every reader. The publish fan-out, its
 * send-time re-check, the customer's reach (PR-A) and the admin unanswered
 * queue (PR-B) all come through here, so they can never disagree about who
 * can answer a request. A batch of N requests costs a fixed number of
 * queries — three — whatever N is: the requests' gate, the exclusions, and
 * the providers bound to any of their categories. Nothing is read per request.
 *
 * Same predicates as the discovery list, in the same order: approved
 * providers only, the request's own category (never a DRAFT one), the
 * phone-verification gate, the REL-002 exclusion, and the service-area match
 * applied in memory by the shared matcher. Nothing widens it — a provider who
 * could not find a request on their own screen is not in its audience.
 */

export type AudienceRequest = {
  id: string;
  categoryId: string;
  city: string;
  district: string;
  neighborhood: string | null;
  deliveryMode: RequestDeliveryMode;
};

export type AudienceProvider = {
  id: string;
  userId: string | null;
  contactName: string;
  /** The address a "new request" mail goes to; null when the provider has none. */
  recipient: string | null;
};

export type AudiencePrisma = Pick<
  Prisma.TransactionClient,
  'serviceRequest' | 'providerProfile' | 'serviceRequestProviderExclusion'
>;

/** Where a provider's mail goes: the account's address first, the application's second. */
export function recipientFor(provider: {
  email: string | null;
  user?: { email: string | null } | null;
}): string | null {
  const candidate = provider.user?.email?.trim() || provider.email?.trim();
  return candidate ? candidate : null;
}

/**
 * Every request's audience, keyed by request id, each list ordered by
 * provider id. A request that is not visible to providers (not APPROVED, or
 * stopped by the phone gate) maps to an empty list.
 */
export async function findMatchingProvidersForRequests(
  prisma: AudiencePrisma,
  requests: readonly AudienceRequest[],
): Promise<Map<string, AudienceProvider[]>> {
  const audiences = new Map<string, AudienceProvider[]>(requests.map((request) => [request.id, []]));
  if (requests.length === 0) {
    return audiences;
  }

  const ids = [...new Set(requests.map((request) => request.id))];
  const categoryIds = [...new Set(requests.map((request) => request.categoryId))];

  // Re-reads the requests through the same gate the discovery query applies,
  // so a deployment that requires phone verification does not fan out an
  // unverified request.
  const visibleRows = await prisma.serviceRequest.findMany({
    where: { id: { in: ids }, status: ServiceRequestStatus.APPROVED, ...phoneVerifiedRequestFilter() },
    select: { id: true },
  });
  const visible = new Set(visibleRows.map((row) => row.id));
  if (visible.size === 0) {
    return audiences;
  }

  const [exclusions, providers] = await Promise.all([
    // REL-002 Faz 3: a provider whose match on a request failed is never
    // invited back to it — in the fan-out, and in the send-time re-check.
    prisma.serviceRequestProviderExclusion.findMany({
      where: { requestId: { in: [...visible] } },
      select: { requestId: true, providerId: true },
    }),
    prisma.providerProfile.findMany({
      where: {
        status: ProviderStatus.APPROVED,
        // The binding has to be live supply, not release preparation. A DRAFT
        // category's requests are the admin's own smoke tests, and mailing
        // them out would both hand a provider a request they cannot open and
        // put an unreleased service's name in their inbox.
        serviceCategories: {
          some: { categoryId: { in: categoryIds }, category: { status: { not: ServiceCategoryStatus.DRAFT } } },
        },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        userId: true,
        contactName: true,
        email: true,
        user: { select: { email: true } },
        serviceAreas: { select: { city: true, district: true, neighborhood: true } },
        serviceCategories: {
          where: { categoryId: { in: categoryIds }, category: { status: { not: ServiceCategoryStatus.DRAFT } } },
          select: { categoryId: true },
        },
      },
    }),
  ]);

  const excluded = new Set(exclusions.map((row) => `${row.requestId}\u0000${row.providerId}`));
  // Each request walks only its own category's providers (already in id
  // order), never the whole batch's supply (G-10 PR-B review).
  const providersByCategory = new Map<string, typeof providers>();
  for (const provider of providers) {
    for (const binding of provider.serviceCategories) {
      const group = providersByCategory.get(binding.categoryId);
      if (group) group.push(provider);
      else providersByCategory.set(binding.categoryId, [provider]);
    }
  }

  for (const request of requests) {
    if (!visible.has(request.id)) continue;
    audiences.set(
      request.id,
      (providersByCategory.get(request.categoryId) ?? [])
        .filter(
          (provider) =>
            !excluded.has(`${request.id}\u0000${provider.id}`) &&
            matchesRequestLocation(provider.serviceAreas, request),
        )
        .map((provider) => ({
          id: provider.id,
          userId: provider.userId,
          contactName: provider.contactName,
          recipient: recipientFor(provider),
        })),
    );
  }

  return audiences;
}

/** One request's audience — the batch of one, so the rules cannot drift. */
export async function findMatchingProviders(
  prisma: AudiencePrisma,
  request: AudienceRequest,
): Promise<AudienceProvider[]> {
  return (await findMatchingProvidersForRequests(prisma, [request])).get(request.id) ?? [];
}

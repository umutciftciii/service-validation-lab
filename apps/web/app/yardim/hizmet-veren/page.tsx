import type { Metadata } from 'next';
import { getMarketplacePublishPolicy, getRefundPolicy } from '../../../lib/api';
import { providerHelpSections } from '../../../lib/help-content';
import { HelpArticle } from '../help-article';

export const metadata: Metadata = {
  title: 'Hizmet veren yardımı · TakTick',
  description: 'Başvuru, teklif verme, teklif kredisi ve iade kuralları hakkında yanıtlar.',
  robots: { index: false, follow: true },
};

/** Rendered per request: the rules it quotes are the platform's current ones. */
export const dynamic = 'force-dynamic';

export default async function ProviderHelpPage() {
  const [refundPolicy, autoPublishEnabled] = await Promise.all([getRefundPolicy(), getMarketplacePublishPolicy()]);

  return (
    <HelpArticle
      title="Hizmet veren yardımı"
      lead="Başvuru, teklif verme, teklif kredisi ve iade kuralları hakkında yanıtlar."
      sections={providerHelpSections({
        refundWindowHours: refundPolicy.unviewedOfferRefundWindowHours,
        autoPublishEnabled,
      })}
      other={{ href: '/yardim/musteri', label: 'müşteri yardımı' }}
    />
  );
}

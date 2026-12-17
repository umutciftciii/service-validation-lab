import type { Metadata } from 'next';
import { getMarketplacePublishPolicy, getRefundPolicy } from '../../../lib/api';
import { customerHelpSections } from '../../../lib/help-content';
import { HelpArticle } from '../help-article';

export const metadata: Metadata = {
  title: 'Müşteri yardımı · TakTick',
  description: 'Talep oluşturma, teklifleri karşılaştırma, iletişim bilgilerinin paylaşımı ve iptal hakkında yanıtlar.',
  robots: { index: false, follow: true },
};

/** Rendered per request: the rules it quotes are the platform's current ones. */
export const dynamic = 'force-dynamic';

export default async function CustomerHelpPage() {
  const [refundPolicy, autoPublishEnabled] = await Promise.all([getRefundPolicy(), getMarketplacePublishPolicy()]);

  return (
    <HelpArticle
      title="Müşteri yardımı"
      lead="Talep oluşturma, teklifleri karşılaştırma, iletişim bilgilerinin paylaşımı ve iptal hakkında yanıtlar."
      sections={customerHelpSections({
        refundWindowHours: refundPolicy.unviewedOfferRefundWindowHours,
        autoPublishEnabled,
      })}
      other={{ href: '/yardim/hizmet-veren', label: 'hizmet veren yardımı' }}
    />
  );
}

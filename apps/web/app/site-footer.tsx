import Link from 'next/link';
import { FooterGroup } from './footer-group';
import { ReleaseVersion } from './release-version';

const cols: Array<{ title: string; links: Array<{ label: string; href: string }> }> = [
  {
    title: 'Hizmetler',
    links: [
      { label: 'Tüm Kategoriler', href: '/categories' },
      { label: 'Klima', href: '/categories?q=klima' },
      { label: 'Kombi', href: '/categories?q=kombi' },
      { label: 'Elektrikçi', href: '/categories?q=elektrik' },
      { label: 'Temizlik', href: '/categories?q=temiz' },
      { label: 'Boya Badana', href: '/categories?q=boya' },
    ],
  },
  {
    title: 'Hizmet Veren',
    links: [
      { label: 'Başvuru Yap', href: '/providers/register' },
      { label: 'Hesap Oluştur', href: '/register/provider' },
      { label: 'Hizmet Veren Paneli', href: '/providers/me' },
      { label: 'Nasıl Çalışır', href: '/#nasil-calisir' },
    ],
  },
  {
    title: 'Yardım',
    links: [
      { label: 'Müşteri Yardımı', href: '/yardim/musteri' },
      { label: 'Hizmet Veren Yardımı', href: '/yardim/hizmet-veren' },
      { label: 'İletişim', href: '/iletisim' },
      { label: 'Giriş Yap', href: '/login' },
      { label: 'Taleplerim', href: '/requests/my' },
    ],
  },
  /*
   * Only what can be read. The terms of use, the privacy notice and the rest
   * are not written yet (U-02), and a link to nowhere under their names said
   * they were. Each joins this list with the page it opens.
   */
  {
    title: 'Yasal',
    links: [{ label: 'İletişim Bilgisi Paylaşımı', href: '/sozlesmeler/iletisim-paylasimi' }],
  },
];

type SiteFooterProps = {
  isAuthenticated?: boolean;
};

export function SiteFooter({ isAuthenticated = false }: SiteFooterProps = {}) {
  const visibleCols = cols.map((col) => ({
    ...col,
    links: col.links.filter(
      (link) => !(isAuthenticated && link.href === '/login'),
    ),
  }));

  return (
    <footer className="lp-footer">
      <div className="lp-container">
        <div className="lp-footer-grid">
          <div className="lp-footer-brand">
            <Link className="lp-footer-logo" href="/" aria-label="TakTick ana sayfa">
              <img className="brand-logo" src="/brand/logo.png" alt="TakTick" />
            </Link>
            <p>
              Kategoriye özel talepler ve adil teklif kredisiyle, daha şeffaf bir yerel hizmet
              pazaryeri.
            </p>
          </div>

          {visibleCols.map((c) => (
            <FooterGroup key={c.title} title={c.title} links={c.links} />
          ))}
        </div>

        <div className="lp-footer-bottom">
          <div>
            © {new Date().getFullYear()} TakTick. Tüm hakları saklıdır. <ReleaseVersion />
          </div>
          <nav className="lp-footer-legal" aria-label="Yasal">
            <Link href="/sozlesmeler/iletisim-paylasimi">İletişim Bilgisi Paylaşımı</Link>
          </nav>
        </div>
      </div>
    </footer>
  );
}

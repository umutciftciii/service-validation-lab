import type { Metadata } from 'next';
import Link from 'next/link';
import { apiFetch, Category } from '../../lib/api';
import { SEO_DEFAULT_IMAGE, publicPageMetadata } from '../../lib/seo-metadata';
import { CategorySearch } from '../category-search';
import { CategoryVisual } from '../category-visual';
import { IconArrowRight } from '../landing-icons';

type CategoriesPageProps = {
  searchParams: Promise<{ q?: string; sekil?: string }>;
};

/**
 * The sentence under the heading — also the page's description for a search
 * result. True whether or not a request is reviewed first (U-08): the page's
 * metadata is static text, so it makes no claim that a setting can undo.
 */
const CATALOGUE_INTRO =
  'Kategoriyi seç, o kategoriye özel soruları yanıtla; bölgendeki onaylı hizmet verenlerden teklif iste.';

/**
 * The catalogue is indexable on its clean path only. `?q=` is the same page
 * filtered — a search result, not a page of its own — and is noindex.
 */
export async function generateMetadata({ searchParams }: CategoriesPageProps): Promise<Metadata> {
  return publicPageMetadata({
    route: '/categories',
    params: {},
    title: 'Hizmet kategorileri',
    description: CATALOGUE_INTRO,
    image: SEO_DEFAULT_IMAGE,
    searchParams: await searchParams,
    // The catalogue is the one list of every public category; no record rule applies.
    indexEligible: true,
  });
}

/** Free-text shortcuts; each one really performs the `?q=` search below. */
const POPULAR_SEARCHES = ['Klima', 'Kombi', 'Elektrikçi', 'Su tesisatı', 'Boya badana', 'Ev temizliği'];

/**
 * The shortcuts that lead somewhere (U-06): the search itself is asked, so one
 * whose category is not on sale — or whose question failed — is not offered.
 */
async function popularSearchesWithResults(): Promise<string[]> {
  const answers = await Promise.all(
    POPULAR_SEARCHES.map((label) =>
      apiFetch<Category[]>(`/categories?q=${encodeURIComponent(label)}&limit=1`).then(
        (hits) => hits.length > 0,
        () => false,
      ),
    ),
  );
  return POPULAR_SEARCHES.filter((_, index) => answers[index]);
}

/**
 * How a service can be taken (MATCH-001). A hybrid category is offered both
 * ways, so it is in both lists. A category older than the field reads ON_SITE.
 *
 * There is no city filter here: which businesses work where is decided when a
 * request is matched, and the catalogue does not say — the vitrin does filter
 * by place, because a card names its own.
 */
const DELIVERY_FILTERS = [
  {
    value: 'yerinde',
    label: 'Yerinde',
    matches: (category: Category) => (category.deliveryModel ?? 'ON_SITE') !== 'REMOTE',
  },
  {
    value: 'uzaktan',
    label: 'Uzaktan',
    matches: (category: Category) => category.deliveryModel === 'REMOTE' || category.deliveryModel === 'HYBRID',
  },
] as const;

export default async function CategoriesPage({ searchParams }: CategoriesPageProps) {
  const { q, sekil } = await searchParams;
  const term = q?.trim() ?? '';
  const path = term ? `/categories?q=${encodeURIComponent(term)}` : '/categories';
  const [listed, popular] = await Promise.all([apiFetch<Category[]>(path), popularSearchesWithResults()]);

  // A filter over what is listed, offered only for ways of working that are.
  const offered = DELIVERY_FILTERS.filter((filter) => listed.some((category) => filter.matches(category)));
  const delivery = offered.length > 1 ? (offered.find((filter) => filter.value === sekil) ?? null) : null;
  const categories = delivery ? listed.filter(delivery.matches) : listed;
  const listHref = (value: string | null) => {
    const query = new URLSearchParams();
    if (term) query.set('q', term);
    if (value) query.set('sekil', value);
    return query.size > 0 ? `/categories?${query.toString()}` : '/categories';
  };

  const hasSearch = term.length > 0;
  const isEmpty = categories.length === 0;

  return (
    <main id="icerik" className="cat-page">
      <div className="cat-page-shell">
        <nav className="breadcrumbs" aria-label="Breadcrumb">
          <Link href="/">Ana sayfa</Link>
          <span aria-hidden="true">/</span>
          <span>Kategoriler</span>
        </nav>

        <header className="cat-page-head">
          <h1 className="cat-page-title">Hizmet kategorileri</h1>
          <p className="cat-page-subtitle">{CATALOGUE_INTRO}</p>
        </header>

        <div className="cat-page-search">
          <CategorySearch
            variant="hero"
            placeholder="Kategori ara — örn. klima, boya, tesisat"
          />
        </div>

        {popular.length > 0 ? (
          <div className="cat-page-popular" data-testid="popular-searches">
            <span className="cat-page-popular-label">Popüler aramalar:</span>
            {popular.map((label) => (
              <Link className="tag-outline" key={label} href={`/categories?q=${encodeURIComponent(label)}`}>
                {label}
              </Link>
            ))}
          </div>
        ) : null}

        <div className="cat-page-body">
          <aside className="cat-page-rail" aria-label="Kategori filtreleri">
            <div className="cat-rail-group">
              <span className="cat-rail-title">Arama</span>
              <p className="lp-muted" style={{ fontSize: 13, margin: 0 }}>
                {hasSearch ? (
                  <>
                    “{term}” için filtrelenmiş liste. <Link href="/categories">Aramayı temizle</Link>
                  </>
                ) : (
                  'Tüm aktif kategoriler listeleniyor.'
                )}
              </p>
            </div>

            {offered.length > 1 ? (
              <nav className="cat-rail-group" aria-labelledby="sekil-baslik" data-testid="delivery-filter">
                <span className="cat-rail-title" id="sekil-baslik">
                  Hizmet şekli
                </span>
                <ul className="cat-rail-list">
                  <li>
                    <Link href={listHref(null)} aria-current={delivery ? undefined : 'true'}>
                      Tümü
                    </Link>
                  </li>
                  {offered.map((filter) => (
                    <li key={filter.value}>
                      <Link href={listHref(filter.value)} aria-current={delivery === filter ? 'true' : undefined}>
                        {filter.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </nav>
            ) : null}

            <div className="cat-rail-cta">
              <p className="lp-muted" style={{ fontSize: 13 }}>
                Aradığın kategori listede yoksa en yakın kategoriden talep açabilir, iş detayını
                açıklama alanında anlatabilirsin.
              </p>
              <Link className="btn btn-secondary btn-block" href="/#lp-sss">
                Nasıl çalışır?
                <IconArrowRight size={12} />
              </Link>
            </div>
          </aside>

          <div className="cat-page-results">
            <div className="cat-page-meta">
              <span className="cat-page-meta-text">
                {isEmpty
                  ? hasSearch
                    ? `“${term}” için sonuç bulunamadı`
                    : 'Kategori bulunamadı'
                  : hasSearch
                    ? `“${term}” için ${categories.length} kategori`
                    : `${categories.length} kategori`}
              </span>
              {hasSearch ? (
                <Link className="cat-page-meta-link" href="/categories">
                  Aramayı temizle
                </Link>
              ) : null}
            </div>

            {isEmpty ? (
              <div className="cat-page-empty">
                <h2 className="cat-page-empty-title">
                  {hasSearch ? 'Aramana uygun kategori bulunamadı.' : 'Henüz kategori yok.'}
                </h2>
                <p className="cat-page-empty-desc">
                  {hasSearch
                    ? 'Farklı bir anahtar kelime dene veya tüm kategorilere göz at.'
                    : 'Yeni kategoriler eklendiğinde burada listelenecek.'}
                </p>
                {hasSearch ? (
                  <Link className="cat-page-empty-cta" href="/categories">
                    Tüm kategorileri göster
                  </Link>
                ) : null}
              </div>
            ) : (
              <div className="cat-row-list">
                {categories.map((category) => (
                  <Link
                    className="cat-row"
                    href={`/categories/${category.slug}`}
                    key={category.id}
                  >
                    <span className="cat-row-media">
                      <CategoryVisual
                        imageUrl={category.imageUrl}
                        illustrationKey={category.illustrationKey}
                        iconKey={category.iconKey}
                        name={category.name}
                        iconSize={28}
                        alt=""
                      />
                    </span>
                    <span className="cat-row-body">
                      <span className="cat-row-name">{category.name}</span>
                      {category.description ? (
                        <span className="cat-row-desc">{category.description}</span>
                      ) : null}
                    </span>
                    <span className="cat-row-cta">
                      <span className="btn btn-secondary btn-sm">
                        Talep oluştur
                        <IconArrowRight size={12} />
                      </span>
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

import Link from 'next/link';
import { PANEL_SEARCH_MAX } from '../lib/panel-search';

export type PanelSearchHit = {
  key: string;
  href: string;
  title: string;
  /** The line under the title: reference, place, date. */
  meta: string;
  status: string;
};

export type PanelSearchGroup = {
  key: string;
  title: string;
  /** Null when the list could not be read — never shown as "no results". */
  hits: PanelSearchHit[] | null;
};

type PanelSearchResultsProps = {
  prefix: 'cdash' | 'pdash';
  action: string;
  term: string;
  /** What can be found here, in one sentence; shown before anything is asked. */
  hint: string;
  groups: PanelSearchGroup[];
};

/** The search screen both panels share: the field, then one list per kind. */
export function PanelSearchResults({ prefix, action, term, hint, groups }: PanelSearchResultsProps) {
  const total = groups.reduce((sum, group) => sum + (group.hits?.length ?? 0), 0);
  const failed = groups.filter((group) => group.hits === null);

  return (
    <>
      <header className={`${prefix}-page-head`}>
        <h1 className={`${prefix}-page-title`}>{term ? `“${term}” için sonuçlar` : 'Panelde ara'}</h1>
        <p className={`${prefix}-page-sub`}>{hint}</p>
      </header>

      <form className="panel-search-form" role="search" aria-label="Arama" action={action} method="get">
        <label className="lbl" htmlFor="panel-search-q">
          Aranacak kelime veya numara
        </label>
        <div className="panel-search-row">
          <input
            className="inp"
            id="panel-search-q"
            type="search"
            name="q"
            defaultValue={term}
            maxLength={PANEL_SEARCH_MAX}
            autoComplete="off"
          />
          <button className={`${prefix}-btn ${prefix}-btn-primary`} type="submit">
            Ara
          </button>
        </div>
      </form>

      {term ? (
        <p className="tabstrip-count" role="status" data-testid="panel-search-count">
          {total} sonuç
        </p>
      ) : null}

      {failed.length > 0 && term ? (
        <div className={`${prefix}-notice ${prefix}-notice-warn`} role="status">
          {failed.map((group) => group.title).join(' ve ')} şu anda aranamadı. Birazdan yeniden deneyin.
        </div>
      ) : null}

      {term
        ? groups
            .filter((group) => group.hits && group.hits.length > 0)
            .map((group) => (
              <section key={group.key} aria-labelledby={`ara-${group.key}`} data-testid={`panel-search-${group.key}`}>
                <h2 className="panel-search-heading" id={`ara-${group.key}`}>
                  {group.title} ({group.hits?.length})
                </h2>
                <ul className="cdash-history">
                  {group.hits?.map((hit) => (
                    <li className="cdash-history-item" key={hit.key}>
                      <span className="tag tag-neutral">{hit.status}</span>
                      <Link className="cdash-history-name" href={hit.href}>
                        {hit.title}
                      </Link>
                      <span className="cdash-history-time">{hit.meta}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))
        : null}

      {term && total === 0 && failed.length === 0 ? (
        <div className={`${prefix}-empty`}>
          <h2>Sonuç bulunamadı</h2>
          <p>Daha kısa bir kelime ya da talep veya teklif numarasının tamamını deneyin.</p>
        </div>
      ) : null}
    </>
  );
}

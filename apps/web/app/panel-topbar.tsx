import Link from 'next/link';
import type { PanelAlert } from '../lib/panel-alerts';
import { PANEL_SEARCH_MAX } from '../lib/panel-search';
import { DisclosureMenu } from './disclosure-menu';
import { IconBell, IconSearch } from './landing-icons';

type Prefix = 'cdash' | 'pdash';

type PanelSearchProps = {
  prefix: Prefix;
  /** The results screen; the form is an ordinary GET to it. */
  action: string;
  placeholder: string;
};

/**
 * The topbar search. A form and nothing else: Enter or the button opens the
 * results screen with the words in its address, with or without JavaScript.
 *
 * On a phone the bar has no room for the field, so there a link to the same
 * screen stands in for it, and the field is the first thing on that screen.
 */
export function PanelSearch({ prefix, action, placeholder }: PanelSearchProps) {
  return (
    <form className={`${prefix}-topbar-search`} role="search" aria-label="Panelde ara" action={action} method="get">
      <input
        type="search"
        name="q"
        aria-label="Panelde ara"
        placeholder={placeholder}
        maxLength={PANEL_SEARCH_MAX}
        autoComplete="off"
      />
      <button type="submit" className="panel-search-submit" aria-label="Ara">
        <IconSearch size={16} />
      </button>
    </form>
  );
}

export function PanelSearchLink({ prefix, action }: Pick<PanelSearchProps, 'prefix' | 'action'>) {
  return (
    <Link className={`${prefix}-icon-btn panel-search-link`} href={action} aria-label="Panelde ara">
      <IconSearch size={16} />
    </Link>
  );
}

type PanelBellProps = {
  prefix: Prefix;
  alerts: PanelAlert[];
  /** Something could not be read, so an empty list is not "nothing waits". */
  unavailable: boolean;
};

/**
 * The bell: what is waiting on this account, as links to where it is dealt
 * with. The number is in the button's name as well as on the badge.
 */
export function PanelBell({ prefix, alerts, unavailable }: PanelBellProps) {
  const total = alerts.reduce((sum, alert) => sum + alert.count, 0);

  return (
    <DisclosureMenu className="panel-bell" testId="panel-bell">
      <summary
        className={`${prefix}-icon-btn`}
        aria-label={total > 0 ? `Bildirimler, ${total} bekleyen` : 'Bildirimler'}
      >
        <IconBell size={16} />
        {total > 0 ? (
          <span className="panel-bell-count" aria-hidden="true">
            {total > 99 ? '99+' : total}
          </span>
        ) : null}
      </summary>
      <div className="panel-bell-menu">
        <p className="panel-bell-title">Sizi bekleyenler</p>
        {alerts.length > 0 ? (
          <ul className="panel-bell-list">
            {alerts.map((alert) => (
              <li key={alert.key}>
                <Link href={alert.href}>{alert.text}</Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="panel-bell-empty">
            {unavailable ? 'Bildirimler şu anda getirilemedi.' : 'Şu anda sizi bekleyen bir şey yok.'}
          </p>
        )}
      </div>
    </DisclosureMenu>
  );
}

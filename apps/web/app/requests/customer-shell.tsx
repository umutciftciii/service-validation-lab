import Link from 'next/link';
import type { ReactNode } from 'react';
import type { AuthUser } from '../../lib/api';
import {
  IconChevronDown,
  IconClipList,
  IconCompare,
  IconHelp,
  IconMessage,
  IconPlus,
  IconSettings,
  IconUsers,
} from '../landing-icons';
import { DisclosureMenu } from '../disclosure-menu';
import { PanelDrawer } from '../panel-drawer';
import { PanelBell, PanelSearch, PanelSearchLink } from '../panel-topbar';
import { loadUnreadMessageCount } from '../../lib/api';
import { customerAlerts } from '../../lib/panel-alerts';
import { LogoutButton } from '../session/logout-button';
import { SessionGuard } from '../session/session-guard';
import { loadCustomerPanelCounts, loadCustomerRequests } from './customer-panel-data';

type CustomerShellProps = {
  user: AuthUser;
  active?: 'requests' | 'offers' | 'compare' | 'matches' | 'messages' | 'settings' | 'support' | 'search';
  children: ReactNode;
};

/**
 * The customer panel frame.
 *
 * The sidebar counters are loaded here rather than passed in. As a prop they
 * were only ever supplied by the requests screen, so every other route in the
 * panel — profile, password, an offer — rendered the same sidebar with the
 * numbers missing. Loading them in the frame makes that impossible to forget,
 * and the loader is memoised for the render, so the screen that also needs the
 * request list still fetches it once.
 */
export async function CustomerShell({
  user,
  active = 'requests',
  children,
}: CustomerShellProps) {
  const display = displayName(user);
  const initials = getInitials(display);
  // Both loaded here rather than passed in, for the reason the counters already
  // were: they describe the account, not the screen, and a sidebar that only
  // knew them on one route showed every other route a panel with the numbers
  // missing.
  const [counts, unread, requests] = await Promise.all([
    loadCustomerPanelCounts(),
    loadUnreadMessageCount(),
    loadCustomerRequests().catch(() => null),
  ]);

  const navItems: ReadonlyArray<{
    key: NonNullable<CustomerShellProps['active']>;
    label: string;
    Icon: typeof IconClipList;
    /**
     * Never null any more. Every entry in this panel goes somewhere real, which
     * is what let the disabled branch — and the "Yakında" chip that was the
     * only thing it ever drew — come out of the renderer below entirely.
     */
    href: string;
    /** Whether this section prints a counter at all. See the renderer. */
    counted?: boolean;
    count?: number | undefined;
  }> = [
    {
      key: 'requests',
      label: 'Taleplerim',
      Icon: IconClipList,
      href: '/requests/my',
      counted: true,
      count: counts?.requests,
    },
    // Offers have their own screen. It used to point at /requests/my — the same
    // href as the item above it — so on the requests screen the link led to the
    // page already open and appeared to do nothing at all.
    {
      key: 'offers',
      label: 'Teklifler',
      Icon: IconCompare,
      href: '/requests/offers',
      counted: true,
      count: counts?.offers,
    },
    // Matches have their own screen too, and for the same reason: this entry
    // carried the href of the one above it, so it never went anywhere.
    {
      key: 'matches',
      label: 'Eşleşmelerim',
      Icon: IconUsers,
      href: '/requests/matches',
      counted: true,
      count: counts?.matches,
    },
    // No longer "Yakında": a matched customer can now write to the provider
    // they chose, and the number here is unread messages rather than threads.
    {
      key: 'messages',
      label: 'Mesajlar',
      Icon: IconMessage,
      href: '/mesajlar',
      counted: true,
      count: unread?.total,
    },
    // Destek sits between Mesajlar and Profil ve ayarlar, in both panels and in
    // the same place: it is where somebody goes when the thing they were doing
    // did not work, so it belongs among the sections rather than pinned to the
    // bottom of the sidebar as it used to be. There is no counter — a ticket
    // count is not a number anybody is waiting to see fall, and an empty
    // `cdash-nav-count` slot would draw a dash next to a working link.
    { key: 'support', label: 'Destek', Icon: IconHelp, href: '/destek' },
    { key: 'settings', label: 'Profil ve ayarlar', Icon: IconSettings, href: '/account/profile' },
  ];

  const sidebar = (
    <>
      <div className="cdash-brand">
        <Link href="/" aria-label="TakTick ana sayfa">
          <img className="brand-mark-img" style={{ height: 38 }} src="/brand/icon.png" alt="TakTick" />
        </Link>
        <div style={{ minWidth: 0 }}>
          <div className="cdash-brand-title">Hizmet Alan Paneli</div>
          <div className="cdash-brand-sub">{display}</div>
        </div>
      </div>

      <Link className="cdash-cta" href="/categories">
        <IconPlus size={14} />
        <span>Yeni Talep Oluştur</span>
      </Link>

      <nav className="cdash-nav" aria-label="Bölüm navigasyonu">
        {navItems.map((item) => {
          const isActive = item.key === active;
          const { Icon } = item;

          return (
            <Link
              key={item.key}
              href={item.href}
              className={`cdash-nav-item${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              data-testid={`cdash-nav-${item.key}`}
            >
              <span className="cdash-nav-icon">
                <Icon size={16} />
              </span>
              <span>{item.label}</span>
              {/*
                Only the sections that actually count something carry a counter.
                For those, a number when there is one — zero included, because
                zero is an answer — and a dash only when the counters could not
                be read at all, so an unavailable list never reads as an empty
                one. Destek and Profil ve ayarlar count nothing and print
                nothing, rather than printing a permanent dash that would read
                as a figure nobody could fetch.
              */}
              {item.counted ? (
                <span
                  className="cdash-nav-count"
                  data-testid={`cdash-nav-count-${item.key}`}
                  title={counts ? undefined : 'Sayılar şu anda getirilemedi'}
                >
                  {typeof item.count === 'number' ? item.count : '—'}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </>
  );

  const topbar = (
    <>
      <PanelSearch prefix="cdash" action="/requests/ara" placeholder="Talep, teklif veya işletme ara..." />
      <div className="cdash-topbar-actions">
        <PanelSearchLink prefix="cdash" action="/requests/ara" />
        <PanelBell
          prefix="cdash"
          alerts={customerAlerts({ requests, unreadMessages: unread?.total ?? null })}
          unavailable={requests === null || unread === null}
        />
        <CustomerUserMenu user={user} display={display} initials={initials} />
      </div>
    </>
  );

  return (
    <>
      <PanelDrawer
        prefix="cdash"
        navLabel="Müşteri Paneli navigasyonu"
        title="Hizmet Alan Paneli"
        sidebar={sidebar}
        topbar={topbar}
      >
        {children}
      </PanelDrawer>

      {/*
        Watches the session and offers to extend it before inactivity ends it.
        It decides nothing — the API refuses the next request either way — but
        it is the difference between being told and finding out as a form that
        would not submit.
      */}
      <SessionGuard />
    </>
  );
}

type CustomerUserMenuProps = {
  user: AuthUser;
  display: string;
  initials: string;
};

function CustomerUserMenu({ user, display, initials }: CustomerUserMenuProps) {
  return (
    <DisclosureMenu className="cdash-user">
      <summary className="cdash-user-summary" aria-label="Kullanıcı menüsü">
        <span className="cdash-avatar" aria-hidden="true">
          {initials}
        </span>
        <span className="lp-user-name">{display}</span>
        <span className="cdash-user-caret">
          <IconChevronDown size={12} />
        </span>
      </summary>
      <div className="cdash-user-menu" data-account-menu>
        <div className="cdash-user-info">
          <div className="cdash-user-info-name">{display}</div>
          {user.email ? <div className="cdash-user-info-meta">{user.email}</div> : null}
          <div className="cdash-user-info-role">Müşteri</div>
        </div>
        <div className="cdash-user-divider" />
        <Link className="cdash-user-link" href="/account/profile">
          Profil Bilgileri
        </Link>
        <Link className="cdash-user-link" href="/account/password">
          Şifre Değiştir
        </Link>
        <form action="/logout" method="post">
          <input type="hidden" name="after" value="home" />
          {/*
            The button announces the logout to this application's other tabs
            before the form posts, so a second tab does not sit on a signed-in
            screen until its own next poll. The server-side revoke in `/logout`
            is what actually ends the session.
          */}
          <LogoutButton className="cdash-user-link cdash-user-logout" testId="customer-logout">
            Çıkış Yap
          </LogoutButton>
        </form>
      </div>
    </DisclosureMenu>
  );
}

function displayName(user: AuthUser): string {
  return (user.name && user.name.trim()) || user.email || user.phone || 'Hesabım';
}

function getInitials(value: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  if (!cleaned) return 'M';
  const parts = cleaned.split(/\s+/).slice(0, 2);
  return parts.map((p) => p.charAt(0).toLocaleUpperCase('tr-TR')).join('') || 'M';
}

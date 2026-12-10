'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ReactNode } from 'react';
import Logo from '@/components/Logo';
import CompanySwitcher from '@/components/CompanySwitcher';
import SidebarNavItem from '@/components/SidebarNavItem';
import SidebarNavSection from '@/components/SidebarNavSection';
import { useActionBadges } from '@/hooks/useActionBadges';
import { ModuleKey, useCompanies, useFollowPath } from '@/lib/companies';

const iconClass = 'w-5 h-5';
const strokeProps = {
  fill: 'none',
  viewBox: '0 0 24 24',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};

const ICON = {
  dashboard: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 3h7v9H3V3zM14 3h7v5h-7V3zM14 11h7v10h-7V11zM3 15h7v6H3v-6z" />
    </svg>
  ),
  inbox: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 13h5l1 3h6l1-3h5M3 13V6a2 2 0 012-2h14a2 2 0 012 2v7M3 13v5a2 2 0 002 2h14a2 2 0 002-2v-5" />
    </svg>
  ),
  leads: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M17 20h5v-2a4 4 0 00-3-3.87M9 12a4 4 0 100-8 4 4 0 000 8zm6-8a4 4 0 010 8M2 20v-2a4 4 0 014-4h6a4 4 0 014 4v2" />
    </svg>
  ),
  deals: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M21 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6M3 13l2-7a2 2 0 012-2h10a2 2 0 012 2l2 7M3 13h18M10 17h4" />
    </svg>
  ),
  foreclosure: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 10l9-7 9 7M5 9v11a1 1 0 001 1h12a1 1 0 001-1V9M9 21v-6h6v6" />
      <path d="M2 4l20 16" />
    </svg>
  ),
  probate: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M9 21V8a3 3 0 016 0v13M5 21h14M12 3v2" />
      <path d="M7 12h10" />
    </svg>
  ),
  taxSale: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 21h18M5 21V9l7-5 7 5v12" />
      <path d="M9 21v-5h6v5M9 12h6" />
    </svg>
  ),
  surplus: (
    <svg className={iconClass} {...strokeProps}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7v10M14.5 9.5a2.5 2.5 0 00-5 .6c0 2.6 5 1.6 5 4.2a2.5 2.5 0 01-5 .3" />
    </svg>
  ),
  workToday: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M5 4h4l2 5-2.5 1.5a11 11 0 005 5L15 13l5 2v4a2 2 0 01-2 2A16 16 0 013 6a2 2 0 012-2" />
    </svg>
  ),
  printRun: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 7l9 6 9-6M5 5h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z" />
    </svg>
  ),
  outreach: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />
    </svg>
  ),
  prune: (
    <svg className={iconClass} {...strokeProps}>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12" />
    </svg>
  ),
  ratings: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9L12 3z" />
    </svg>
  ),
  references: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M9 12l2 2 4-4M12 3l7 4v5c0 4.5-3 8-7 9-4-1-7-4.5-7-9V7l7-4z" />
    </svg>
  ),
  dealSearch: (
    <svg className={iconClass} {...strokeProps}>
      <circle cx="11" cy="11" r="7" />
      <path d="M21 21l-4.3-4.3" />
    </svg>
  ),
  drip: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M13 3L4 14h7l-1 7 9-11h-7l1-7z" />
    </svg>
  ),
  comps: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 3v18h18M7 14l4-4 4 4 5-6" />
    </svg>
  ),
  partners: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M3 21v-2a4 4 0 013-3.87M21 21v-2a4 4 0 00-3-3.87M7 7a4 4 0 108 0 4 4 0 00-8 0zM16 3.13a4 4 0 010 7.75" />
    </svg>
  ),
  team: (
    <svg className={iconClass} {...strokeProps}>
      <path d="M12 4a4 4 0 100 8 4 4 0 000-8zM4 20v-1a6 6 0 016-6h4a6 6 0 016 6v1" />
    </svg>
  ),
  settings: (
    <svg className={iconClass} {...strokeProps}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 01-2.9 2.9l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1A1.7 1.7 0 009 19.4a1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 01-2.9-2.9l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1A1.7 1.7 0 004.6 9a1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 012.9-2.9l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 012.9 2.9l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z" />
    </svg>
  ),
};

type NavItem = {
  label: string;
  href: string;
  icon: ReactNode;
  badge?: number;
  /** Shown only while the selected company runs this pipeline. */
  module?: ModuleKey;
};

type NavGroup = { label: string; items: NavItem[] };

// Deal Search, Comps and Partners (buyers) are property wholesaling tools,
// so they go with Property Leads. Inbox, Deals and Drip Campaigns serve every
// company and always show.
function buildNavGroups(badges: { needsReply: number; newLeads: number }): NavGroup[] {
  return [
    {
      label: 'Workspace',
      items: [
        { label: 'Dashboard', href: '/dashboard', icon: ICON.dashboard },
        { label: 'Inbox', href: '/inbox', icon: ICON.inbox, badge: badges.needsReply },
        // Deals is not a pipeline, it is the far end of all of them: the list
        // is every Lead at a deal status, whatever pipeline it came in through.
        { label: 'Deals', href: '/deals', icon: ICON.deals },
      ],
    },
    {
      label: 'Pipeline',
      items: [
        { label: 'Property Leads', href: '/leads', icon: ICON.leads, badge: badges.newLeads, module: 'PROPERTY_LEADS' },
        { label: 'Foreclosures', href: '/foreclosures', icon: ICON.foreclosure, module: 'FORECLOSURES' },
        { label: 'Probate', href: '/probate', icon: ICON.probate, module: 'PROBATE' },
        { label: 'Tax Sales', href: '/tax-sales', icon: ICON.taxSale, module: 'TAX_SALES' },
        { label: 'Surplus Funds', href: '/surplus-funds', icon: ICON.surplus, module: 'SURPLUS_FUNDS' },
      ],
    },
    // The surplus pages people go to, out of the board's old More menu. The
    // board keeps an Actions menu for what works on its current filters.
    {
      label: 'Surplus work',
      items: [
        { label: 'Work today', href: '/surplus-funds/session', icon: ICON.workToday, module: 'SURPLUS_FUNDS' },
        { label: 'Print run', href: '/surplus-funds/print-run', icon: ICON.printRun, module: 'SURPLUS_FUNDS' },
        { label: 'Outreach list', href: '/surplus-funds/outreach', icon: ICON.outreach, module: 'SURPLUS_FUNDS' },
        { label: 'Weekly prune', href: '/surplus-funds/prune', icon: ICON.prune, module: 'SURPLUS_FUNDS' },
        { label: 'A/B ratings', href: '/surplus-funds/ratings', icon: ICON.ratings, module: 'SURPLUS_FUNDS' },
        { label: 'References', href: '/surplus-funds/references', icon: ICON.references, module: 'SURPLUS_FUNDS' },
      ],
    },
    {
      label: 'Acquisition',
      items: [
        { label: 'Deal Search', href: '/deal-search', icon: ICON.dealSearch, module: 'PROPERTY_LEADS' },
        { label: 'Drip Campaigns', href: '/drip-campaigns', icon: ICON.drip },
        { label: 'Comps & Analysis', href: '/comps-analysis', icon: ICON.comps, module: 'PROPERTY_LEADS' },
      ],
    },
    {
      label: 'Network',
      items: [
        { label: 'Partners', href: '/settings/partners', icon: ICON.partners, module: 'PROPERTY_LEADS' },
        { label: 'Team', href: '/settings/team', icon: ICON.team },
      ],
    },
  ];
}

/**
 * The nav link the page belongs to: the longest href that is the path or a
 * parent of it. /surplus-funds/session lights Work today, not Surplus Funds.
 */
export function longestMatch(pathname: string, hrefs: string[]): string | null {
  let best: string | null = null;
  for (const h of hrefs) {
    const hit = h === '/dashboard' ? pathname === h : pathname === h || pathname.startsWith(`${h}/`);
    if (hit && (!best || h.length > best.length)) best = h;
  }
  return best;
}

interface SidebarProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export default function Sidebar({
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const width = collapsed ? 'md:w-16' : 'md:w-60';
  const mobileTransform = mobileOpen ? 'translate-x-0' : '-translate-x-full';
  const badges = useActionBadges();
  const { shows } = useCompanies();
  const pathname = usePathname();
  useFollowPath(pathname);
  const navGroups = buildNavGroups(badges)
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.module || shows(i.module)) }))
    .filter((g) => g.items.length > 0);
  const activeHref = longestMatch(
    pathname,
    navGroups.flatMap((g) => g.items.map((i) => i.href)),
  );

  return (
    <aside
      className={`dark fixed top-0 left-0 h-screen z-40 w-60 ${width} md:translate-x-0 ${mobileTransform}
        transition-[width,transform] duration-200 ease-out
        bg-gray-900 border-r border-gray-800
        flex flex-col overflow-hidden`}
      aria-label="Primary"
    >
      {/* Logo header */}
      <div
        className={`flex items-center h-14 ${
          collapsed ? 'justify-center px-0' : 'px-4'
        }`}
      >
        <Link
          href="/dashboard"
          onClick={onCloseMobile}
          className="flex items-center"
          aria-label="Dealcore home"
        >
          {collapsed ? <Logo size="sm" showText={false} /> : <Logo size="md" />}
        </Link>
      </div>

      <div className={collapsed ? 'px-2' : 'px-3'}>
        <CompanySwitcher variant="sidebar" collapsed={collapsed} />
      </div>

      {/* Nav */}
      <nav className={`flex-1 overflow-y-auto overflow-x-hidden py-4 ${collapsed ? 'px-2' : 'px-3'}`}>
        {navGroups.map((group) => (
          <SidebarNavSection key={group.label} label={group.label} collapsed={collapsed}>
            {group.items.map((item) => (
              <SidebarNavItem
                key={item.href}
                label={item.label}
                href={item.href}
                icon={item.icon}
                badge={item.badge}
                collapsed={collapsed}
                onNavigate={onCloseMobile}
                active={item.href === activeHref}
              />
            ))}
          </SidebarNavSection>
        ))}
      </nav>

      {/* Bottom: Settings + collapse toggle */}
      <div
        className={`border-t border-gray-800 py-3 ${collapsed ? 'px-2' : 'px-3'} space-y-1`}
      >
        <SidebarNavItem
          label="Settings"
          href="/settings"
          icon={ICON.settings}
          collapsed={collapsed}
          onNavigate={onCloseMobile}
        />
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className={`hidden md:flex items-center rounded-md text-gray-400 dark:text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors ${
            collapsed ? 'justify-center w-10 h-10 mx-auto' : 'w-full gap-3 px-3 py-2 text-sm font-medium'
          }`}
        >
          <svg
            className={`w-5 h-5 transition-transform duration-200 ${collapsed ? '' : 'rotate-180'}`}
            {...strokeProps}
          >
            <path d="M13 5l7 7-7 7M5 5l7 7-7 7" />
          </svg>
          {!collapsed && <span>Collapse</span>}
        </button>
      </div>
    </aside>
  );
}

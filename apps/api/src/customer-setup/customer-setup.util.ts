import { FEED_COUNTY_NAMES, paidFeedSet, unknownFeedNames } from '../surplus/surplus-feeds.util';

/**
 * Setting up a customer's own copy of Dealcore (Road to January 3.5). The
 * pure half: what the customer file says, checked, and what the database
 * setup will write. The script in apps/api/scripts/customer-setup/ does the
 * writing; keeping this apart lets it be tested without a database.
 */

export const SETUP_MODULES = ['PROPERTY_LEADS', 'FORECLOSURES', 'PROBATE', 'TAX_SALES', 'SURPLUS_FUNDS'] as const;
export type SetupModule = (typeof SETUP_MODULES)[number];

export interface CustomerFile {
  company: {
    legalName: string;
    shortName?: string;
    phone?: string;
    website?: string;
    websiteUrl?: string;
    address?: string;
    aiPersonaName?: string;
    senderIdText?: string;
    emailDomain?: string;
    emailFromAddress?: string;
    emailFromName?: string;
    filingUrl?: string;
    onePagerUrl?: string;
  };
  owner: { email: string; firstName: string; lastName: string; tempPassword: string };
  /** Pipelines the company runs. Defaults to Surplus Funds alone. */
  modules?: SetupModule[];
  /** The county feeds they pay for, by name: "Lee", "Santa Rosa". */
  counties?: string[];
  /** Their Twilio numbers, in E.164 or any US spelling. */
  phoneNumbers?: { number: string; label?: string; isDefault?: boolean }[];
  /** Seats on the plan, owner included. */
  seats?: number;
}

export interface SetupPlan {
  orgName: string;
  orgSlug: string;
  brandKey: string;
  modules: SetupModule[];
  counties: string[];
  feedVariable: string;
  phoneNumbers: { number: string; label: string; isDefault: boolean }[];
  seats: number;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function e164(raw: string): string | null {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

/** Words that mean the file still carries your companies, copied from an example. */
const OURS = /quick ?cash|dig ?deeper|d\.i\.g|quickcashhomebuyers|digdeeperllc/i;

/**
 * The customer file, checked. Throws one message listing every problem, so a
 * file is fixed in one pass rather than one error at a time.
 */
export function planSetup(file: CustomerFile): SetupPlan {
  const problems: string[] = [];
  const c = file?.company || ({} as CustomerFile['company']);
  const o = file?.owner || ({} as CustomerFile['owner']);

  if (!c.legalName?.trim()) problems.push('company.legalName is required');
  if (OURS.test(JSON.stringify(c))) problems.push('company still names Quick Cash or D.I.G. Deeper; this file is for the customer');
  if (c.emailDomain && !/^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(c.emailDomain)) problems.push('company.emailDomain should look like mail.example.com');
  if (c.emailFromAddress && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.emailFromAddress)) problems.push('company.emailFromAddress is not an email');
  for (const k of ['websiteUrl', 'filingUrl', 'onePagerUrl'] as const) {
    if (c[k] && !/^https?:\/\/\S+\.\S+$/i.test(c[k]!)) problems.push(`company.${k} must be a full https:// link`);
  }
  if (c.phone && !e164(c.phone)) problems.push('company.phone is not a 10 digit US number');
  if (c.aiPersonaName && !/^[A-Za-z][A-Za-z .'-]{0,29}$/.test(c.aiPersonaName)) problems.push('company.aiPersonaName should be a first name');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email || '')) problems.push('owner.email is required');
  if (!o.firstName?.trim()) problems.push('owner.firstName is required');
  if ((o.tempPassword || '').length < 10) problems.push('owner.tempPassword must be at least 10 characters');

  const modules = (file.modules?.length ? file.modules : ['SURPLUS_FUNDS']) as SetupModule[];
  const badModules = modules.filter((m) => !SETUP_MODULES.includes(m));
  if (badModules.length) problems.push(`unknown modules: ${badModules.join(', ')}`);

  const counties = (file.counties || []).map((x) => String(x).trim()).filter(Boolean);
  const unknown = unknownFeedNames(counties.join(','), FEED_COUNTY_NAMES.map((n) => ({ key: n, county: n })));
  if (unknown.length) problems.push(`counties Dealcore cannot pull: ${unknown.join(', ')} (it can pull ${FEED_COUNTY_NAMES.join(', ')})`);
  if (modules.includes('SURPLUS_FUNDS') && !counties.length) problems.push('a surplus customer needs at least one county');

  const phoneNumbers = (file.phoneNumbers || []).map((p, i) => {
    const n = e164(p.number);
    if (!n) problems.push(`phoneNumbers[${i}] is not a US number`);
    return { number: n || p.number, label: p.label?.trim() || `Line ${i + 1}`, isDefault: !!p.isDefault };
  });
  if (phoneNumbers.length && !phoneNumbers.some((p) => p.isDefault)) phoneNumbers[0].isDefault = true;

  const seats = file.seats ?? 3;
  if (!Number.isInteger(seats) || seats < 1 || seats > 100) problems.push('seats must be a whole number from 1 to 100');

  if (problems.length) throw new Error(`The customer file has problems:\n- ${problems.join('\n- ')}`);

  const legal = c.legalName.trim();
  // The paid set, spelled the way the variable reads best: the county names.
  const paid = paidFeedSet(counties.join(','));
  const names = FEED_COUNTY_NAMES.filter((n) => paid?.has(n.toLowerCase().replace(/[^a-z]/g, '')));
  return {
    orgName: legal,
    orgSlug: slugify(legal) || 'customer',
    brandKey: slugify(c.shortName || legal) || 'company',
    modules,
    counties: names,
    // An empty list would mean "every county" on a copy, so a customer with
    // no surplus pipeline gets "none" instead.
    feedVariable: names.length ? names.join(', ') : 'none',
    phoneNumbers,
    seats,
  };
}

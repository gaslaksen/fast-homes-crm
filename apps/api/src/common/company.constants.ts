/**
 * Single source of truth for the company's public contact details.
 *
 * COMPANY_PHONE is the Twilio-backed main line. Anything a seller can see
 * (email signatures, the daily brief footer, the unsubscribe page) must use
 * this constant rather than a literal, so there is one place to change it.
 *
 * This is the display number. The per-message outbound "from" number is a
 * separate concern and comes from TWILIO_PHONE_NUMBER / the dialer's caller-ID
 * allowlist.
 */
export const COMPANY_NAME = 'Quick Cash Home Buyers';

/** Display form, e.g. for email signatures. */
export const COMPANY_PHONE = '(888) 574-8121';

/** E.164 form, for tel: links. */
export const COMPANY_PHONE_E164 = '+18885748121';

export const COMPANY_WEBSITE = 'www.quickcashhomebuyers.com';
export const COMPANY_WEBSITE_URL = 'https://www.quickcashhomebuyers.com';

// ─── Sending brands ─────────────────────────────────────────────────────────

/**
 * Which company a seller thinks they are talking to.
 *
 * Dealcore works more than one market under more than one LLC, and a seller
 * must never see the two mixed: a Dig Deeper first email followed by a Quick
 * Cash reply reads as a different company and kills the thread. So the brand
 * is resolved once, from the lead, and carried through the whole send.
 *
 * This describes the brand as a seller sees it. How a brand actually sends
 * (Mailgun domain, deals address) is config and lives in MailerService.
 */
/**
 * Your two companies' keys. A customer's company has its own key, so code
 * that compares keys must treat any other string as an ordinary company.
 */
export type BrandKey = 'qchb' | 'digdeeper' | (string & {});

export interface Brand {
  key: BrandKey;
  companyName: string;
  /** Display form for signatures. */
  phone: string;
  /** E.164 form, for tel: links. */
  phoneE164: string;
  /** Optional: a brand with no public site simply omits the line. */
  website?: string;
  websiteUrl?: string;
  /** The spoken name, for a script: "D.I.G. Deeper" rather than the filed "D.I.G. Deeper LLC". */
  shortName?: string;
  /** The business address as it appears on the company's own documents. */
  address?: string;
  /**
   * Every email and text a PERSON sends on this brand ends with their name,
   * the company, the website and the phone. Asked for by the surplus team so
   * a claimant always has a name and a number to come back to. Automated
   * sends are not signed this way: their templates carry the number already
   * and there is no person to name.
   */
  signOff?: boolean;
  /**
   * How the company sends email: the verified Mailgun domain and the address
   * automated mail comes from. Filled by BrandsService from the brands row,
   * else the Railway variables used before. No domain means "not live yet".
   */
  email?: { domain: string | null; fromAddress: string | null; fromName: string };
  /** The state filing (Sunbiz) and the one-pager, for the credibility packet. */
  filingUrl?: string | null;
  onePagerUrl?: string | null;
  /** The name the AI texts as. "Dax" unless the company set another. */
  personaName?: string;
  /** The sender name on the compliance footer. Null uses the old setting, else the company name. */
  senderIdText?: string | null;
}

/** The AI's name when a company has not set one. */
export const DEFAULT_PERSONA_NAME = 'Dax';

/**
 * Our own wording (system prompts, few-shot examples, first texts, the
 * fallbacks) with the company's AI name in place of Dax. Never applied to
 * the conversation itself, which says what was actually sent.
 */
export function withPersona(text: string, persona?: string | null): string {
  const p = (persona || '').trim();
  if (!text || !p || p === DEFAULT_PERSONA_NAME) return text;
  return text.replace(/\bDax\b/g, p);
}

export const QCHB_BRAND: Brand = {
  key: 'qchb',
  companyName: COMPANY_NAME,
  phone: COMPANY_PHONE,
  phoneE164: COMPANY_PHONE_E164,
  website: COMPANY_WEBSITE,
  websiteUrl: COMPANY_WEBSITE_URL,
};

/**
 * The Florida surplus-funds brand. The name is rendered exactly as the Sunbiz
 * filing has it (D.I.G. DEEPER LLC, document L26000438506) so a claimant who
 * compares an email to the state record sees the same name. The phone is the
 * Jacksonville Twilio number, which is in the phone_numbers table as a sending
 * number too. The website is the static site in apps/digdeeper-site.
 */
export const DIG_DEEPER_BRAND: Brand = {
  key: 'digdeeper',
  companyName: 'D.I.G. Deeper LLC',
  phone: '(904) 595-9620',
  phoneE164: '+19045959620',
  website: 'digdeeperllc.com',
  websiteUrl: 'https://digdeeperllc.com',
  shortName: 'D.I.G. Deeper',
  address: '7901 4th St N, Suite 300, St. Petersburg, Florida 33702',
  signOff: true,
};

/** Everything that is not explicitly another brand is Quick Cash. */
export const DEFAULT_BRAND: Brand = QCHB_BRAND;

export const BRANDS: Record<BrandKey, Brand> = {
  qchb: QCHB_BRAND,
  digdeeper: DIG_DEEPER_BRAND,
};

/**
 * The single rule mapping a lead to a brand.
 *
 * Keep it here rather than at each send site: three separate call sites decide
 * a From address, and if they disagree a seller gets two companies in one
 * thread. Surplus-funds leads are Dig Deeper; everything else is Quick Cash.
 */
export function brandForLeadSource(source?: string | null): Brand {
  return source === 'SURPLUS' ? DIG_DEEPER_BRAND : DEFAULT_BRAND;
}

/**
 * The sign-off block for a message a person sends on a brand, one line per
 * entry, in the order the team asked for: name, company, website, phone.
 * Null when the brand does not sign this way, so callers can leave the body
 * alone. The name line is skipped when there is no name rather than printing
 * a blank.
 */
export function signOffLines(brand: Brand, personName?: string | null): string[] | null {
  if (!brand.signOff) return null;
  const name = (personName || '').trim();
  return [name, brand.companyName, brand.website || '', brand.phone].filter(Boolean);
}

/**
 * The company name a message to this lead may use: the AI's business name,
 * drip and campaign merge fields, the after-hours and opt-out replies.
 *
 * A surplus lead is always D.I.G. Deeper. Anyone else keeps what these
 * messages used before brands: the organization's name, else Quick Cash.
 */
export function businessNameForLead(
  source?: string | null,
  organizationName?: string | null,
  fallback: string = COMPANY_NAME,
): string {
  if (brandForLeadSource(source).key === 'digdeeper') return DIG_DEEPER_BRAND.companyName;
  return organizationName?.trim() || fallback;
}

/**
 * Which brand one of our phone numbers belongs to.
 *
 * Each brand has its own A2P 10DLC campaign, and a carrier registers a text
 * under the campaign of the number it is sent from. A number is the brand
 * whose phone it is; every other number is Quick Cash's. Compared on the last
 * ten digits so any stored spelling matches.
 */
export function brandForNumber(number?: string | null): Brand {
  const key = (number || '').replace(/\D/g, '').slice(-10);
  if (key.length !== 10) return DEFAULT_BRAND;
  return (
    Object.values(BRANDS).find((b) => b.phoneE164.replace(/\D/g, '').slice(-10) === key) ||
    DEFAULT_BRAND
  );
}

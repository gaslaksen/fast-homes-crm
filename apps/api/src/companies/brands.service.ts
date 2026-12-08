import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleKey } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  BRANDS,
  Brand,
  DEFAULT_BRAND,
  DEFAULT_PERSONA_NAME,
  DIG_DEEPER_BRAND,
  QCHB_BRAND,
  brandForLeadSource,
} from '../common/company.constants';
import { moduleForSource } from './module-for-source';

/** The brands row columns a Brand is built from. */
export interface BrandRow {
  id?: string;
  key: string;
  legalName: string;
  shortName?: string | null;
  phone?: string | null;
  phoneE164?: string | null;
  website?: string | null;
  websiteUrl?: string | null;
  address?: string | null;
  signOff?: boolean | null;
  emailDomain?: string | null;
  emailFromAddress?: string | null;
  emailFromName?: string | null;
  filingUrl?: string | null;
  onePagerUrl?: string | null;
  aiPersonaName?: string | null;
  senderIdText?: string | null;
}

type Env = (name: string) => string | undefined;

const clean = (v: string | null | undefined): string | null => {
  const t = (v ?? '').trim();
  return t ? t : null;
};

/**
 * The Railway variables and constants each company used before its details
 * moved onto the brands row. A column left empty falls back to these, so the
 * day this ships production sends exactly what it sent the day before. Your
 * two companies have their own variables; any other company (a customer's
 * own copy) uses the generic ones, which that copy sets for itself.
 */
export function legacyFor(key: string, env: Env): Omit<BrandRow, 'key' | 'legalName'> & { legal?: Brand } {
  if (key === DIG_DEEPER_BRAND.key) {
    return {
      legal: DIG_DEEPER_BRAND,
      emailDomain: clean(env('MAILGUN_DIGDEEPER_DOMAIN')),
      emailFromAddress: clean(env('EMAIL_DIGDEEPER_FROM')) || 'deals@digdeeperllc.com',
      emailFromName: clean(env('EMAIL_DIGDEEPER_FROM_NAME')),
      websiteUrl: clean(env('DIGDEEPER_WEBSITE_URL')),
      filingUrl: clean(env('DIGDEEPER_SUNBIZ_URL')),
      onePagerUrl: clean(env('DIGDEEPER_ONEPAGER_URL')),
    };
  }
  if (key === QCHB_BRAND.key) {
    return {
      legal: QCHB_BRAND,
      emailDomain: clean(env('MAILGUN_DOMAIN')) || 'crm.quickcashhomebuyers.com',
      emailFromAddress: clean(env('EMAIL_DEALS_FROM')) || 'deals@quickcashhomebuyers.com',
      emailFromName: clean(env('EMAIL_DEALS_FROM_NAME')),
    };
  }
  return {
    emailDomain: clean(env('MAILGUN_DOMAIN')),
    emailFromAddress: clean(env('EMAIL_DEALS_FROM')),
    emailFromName: clean(env('EMAIL_DEALS_FROM_NAME')),
  };
}

/**
 * One company as every send sees it: the brands row, with each empty column
 * filled from what that company used before (legacyFor). Pure, so the
 * fallbacks are pinned by tests.
 */
export function brandFromRow(row: BrandRow, env: Env): Brand {
  const old = legacyFor(row.key, env);
  const legal = old.legal;
  const companyName = clean(row.legalName) || legal?.companyName || row.key;
  const websiteUrl = clean(row.websiteUrl) || legal?.websiteUrl || old.websiteUrl || null;
  return {
    key: row.key,
    companyName,
    shortName: clean(row.shortName) || legal?.shortName || undefined,
    phone: clean(row.phone) || legal?.phone || '',
    phoneE164: clean(row.phoneE164) || legal?.phoneE164 || '',
    website: clean(row.website) || legal?.website || undefined,
    websiteUrl: websiteUrl || undefined,
    address: clean(row.address) || legal?.address || undefined,
    signOff: row.signOff ?? legal?.signOff ?? false,
    email: {
      domain: clean(row.emailDomain) || old.emailDomain || null,
      fromAddress: clean(row.emailFromAddress) || old.emailFromAddress || null,
      fromName: clean(row.emailFromName) || old.emailFromName || companyName,
    },
    filingUrl: clean(row.filingUrl) || old.filingUrl || null,
    onePagerUrl: clean(row.onePagerUrl) || old.onePagerUrl || null,
    personaName: clean(row.aiPersonaName) || DEFAULT_PERSONA_NAME,
    senderIdText: clean(row.senderIdText),
  };
}

/** A legacy constant as a full Brand, for an account with no brands rows. */
function legacyBrand(b: Brand, env: Env): Brand {
  return brandFromRow({ key: b.key, legalName: b.companyName }, env);
}

interface OrgBrands {
  at: number;
  byKey: Map<string, Brand>;
  byId: Map<string, Brand>;
  byModule: Map<ModuleKey, Brand>;
  /** The company that runs Property Leads, else the first one. */
  fallback: Brand | null;
}

const CACHE_MS = 60_000;

/**
 * Which company a lead, a number or a send belongs to, read from the brands
 * table: the one place outbound content gets a company name, phone, website,
 * sign-off, email setup, credibility links and AI persona.
 *
 * A lead's company follows its source through brand_modules (surplus is the
 * company that runs Surplus Funds), the same rule the enrollment guard uses.
 * An account with no brands rows, or a pipeline no company runs, falls back
 * to the old constants, so nothing goes out unbranded.
 *
 * Rows are cached for a minute per account; invalidate() after an edit.
 */
@Injectable()
export class BrandsService {
  private readonly logger = new Logger(BrandsService.name);
  private cache = new Map<string, OrgBrands>();

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  private env: Env = (name) => this.config.get<string>(name);

  invalidate(organizationId?: string | null) {
    if (organizationId) this.cache.delete(organizationId);
    else this.cache.clear();
  }

  private async load(organizationId: string): Promise<OrgBrands | null> {
    const hit = this.cache.get(organizationId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    try {
      const rows = await this.prisma.brand.findMany({
        where: { organizationId, active: true },
        include: { modules: { select: { module: true } } },
        orderBy: { createdAt: 'asc' },
      });
      const byKey = new Map<string, Brand>();
      const byId = new Map<string, Brand>();
      const byModule = new Map<ModuleKey, Brand>();
      for (const r of rows) {
        const b = brandFromRow(r, this.env);
        byKey.set(r.key, b);
        byId.set(r.id, b);
        for (const m of r.modules) byModule.set(m.module, b);
      }
      const entry: OrgBrands = {
        at: Date.now(),
        byKey,
        byId,
        byModule,
        fallback: byModule.get('PROPERTY_LEADS') || (rows[0] ? byId.get(rows[0].id)! : null),
      };
      this.cache.set(organizationId, entry);
      return entry;
    } catch (err: any) {
      // A lookup failure must not stop a send: the constants still brand it.
      this.logger.warn(`Brands for ${organizationId} not loaded, using the built-in companies: ${err.message}`);
      return null;
    }
  }

  /** The company a lead sends as. */
  async forLead(lead: { source?: string | null; organizationId?: string | null }): Promise<Brand> {
    const org = lead.organizationId ? await this.load(lead.organizationId) : null;
    const hit = org?.byModule.get(moduleForSource(lead.source));
    if (hit) return hit;
    if (org?.byKey.size) {
      // A pipeline no company runs: the old rule picks between your two
      // companies when both exist, else the account's main company.
      const legacy = org.byKey.get(brandForLeadSource(lead.source).key);
      return legacy || org.fallback!;
    }
    return legacyBrand(brandForLeadSource(lead.source), this.env);
  }

  /**
   * The company name a message to this lead may use: the AI's business name,
   * drip and campaign merge fields, the after-hours and opt-out replies.
   * Quick Cash keeps what these messages always said, the account's own name;
   * every other company says its own name.
   */
  async businessNameForLead(
    lead: { source?: string | null; organizationId?: string | null },
    organizationName?: string | null,
  ): Promise<string> {
    const brand = await this.forLead(lead);
    if (brand.key === QCHB_BRAND.key) return organizationName?.trim() || brand.companyName;
    return brand.companyName;
  }

  /** The account's main company: mail with no lead behind it, the team digest. */
  async defaultFor(organizationId?: string | null): Promise<Brand> {
    const org = organizationId ? await this.load(organizationId) : null;
    return org?.fallback || legacyBrand(DEFAULT_BRAND, this.env);
  }

  async byId(organizationId: string | null | undefined, brandId: string | null | undefined): Promise<Brand | null> {
    if (!organizationId || !brandId) return null;
    return (await this.load(organizationId))?.byId.get(brandId) || null;
  }

  async byKey(organizationId: string | null | undefined, key: string): Promise<Brand> {
    const org = organizationId ? await this.load(organizationId) : null;
    const hit = org?.byKey.get(key);
    if (hit) return hit;
    const legacy = BRANDS[key];
    return legacy ? legacyBrand(legacy, this.env) : org?.fallback || legacyBrand(DEFAULT_BRAND, this.env);
  }

  /** Every company in the account, for pickers and per-company lists. */
  async all(organizationId?: string | null): Promise<Brand[]> {
    const org = organizationId ? await this.load(organizationId) : null;
    if (org?.byKey.size) return [...org.byKey.values()];
    return Object.values(BRANDS).map((b) => legacyBrand(b, this.env));
  }

  /** A built-in company with its fallbacks, for code that has no account in hand. */
  legacy(b: Brand = DEFAULT_BRAND): Brand {
    return legacyBrand(b, this.env);
  }
}

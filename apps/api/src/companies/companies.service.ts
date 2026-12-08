import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleKey } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { prettyNumber, toE164 } from '../phone-numbers/phone-numbers.service';
import { BrandsService, brandFromRow } from './brands.service';

export interface CompanyView {
  id: string;
  key: string;
  legalName: string;
  /** What the switcher shows: the spoken name when there is one. */
  name: string;
  modules: ModuleKey[];
}

// Kept in its own file so BrandsService can use it without importing this
// one (each importing the other left one undefined when Nest started).
export { moduleForSource } from './module-for-source';

/** The order the pipelines appear in the menu. */
const MODULE_ORDER: ModuleKey[] = [
  'PROPERTY_LEADS',
  'FORECLOSURES',
  'PROBATE',
  'TAX_SALES',
  'SURPLUS_FUNDS',
];

/** The company fields an admin edits on Settings > Companies. */
export const COMPANY_EDITABLE = [
  'legalName',
  'shortName',
  'phone',
  'website',
  'websiteUrl',
  'address',
  'signOff',
  'emailDomain',
  'emailFromAddress',
  'emailFromName',
  'filingUrl',
  'onePagerUrl',
  'aiPersonaName',
  'senderIdText',
] as const;
export type CompanyEditable = (typeof COMPANY_EDITABLE)[number];

const URL_FIELDS: CompanyEditable[] = ['websiteUrl', 'filingUrl', 'onePagerUrl'];

/**
 * One field of an admin's edit, cleaned, or a 400 saying what is wrong.
 * Empty means "not set": the send falls back to the old setting.
 */
export function cleanCompanyField(field: CompanyEditable, raw: unknown): string | boolean | null {
  if (field === 'signOff') return !!raw;
  const v = String(raw ?? '').trim();
  if (!v) {
    if (field === 'legalName') throw new BadRequestException('The company name cannot be empty.');
    return null;
  }
  if (v.length > 300) throw new BadRequestException(`${field} is too long.`);
  if (URL_FIELDS.includes(field) && !/^https?:\/\/\S+\.\S+$/i.test(v)) {
    throw new BadRequestException('Links must start with https:// and be a full web address.');
  }
  if (field === 'emailFromAddress' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) {
    throw new BadRequestException('The From address is not an email address.');
  }
  if (field === 'emailDomain' && !/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i.test(v)) {
    throw new BadRequestException('The sending domain should look like mail.example.com, with no https:// or @.');
  }
  if (field === 'aiPersonaName' && !/^[A-Za-z][A-Za-z .'-]{0,29}$/.test(v)) {
    throw new BadRequestException('The AI name should be a first name, letters only.');
  }
  if (field === 'senderIdText' && v.length > 60) throw new BadRequestException('Keep the sender name under 60 characters.');
  return field === 'emailDomain' ? v.toLowerCase() : v;
}

@Injectable()
export class CompaniesService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private brands: BrandsService,
  ) {}

  /**
   * Every company in the account as Settings > Companies shows it: what is
   * stored, and what a send actually uses (the stored value, else the old
   * Railway setting), so an empty box can say what it falls back to.
   */
  async settings(organizationId: string) {
    const rows = await this.prisma.brand.findMany({
      where: { organizationId },
      include: { modules: { select: { module: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const rank = (m: ModuleKey) => MODULE_ORDER.indexOf(m);
    return rows.map((r) => {
      const effective = brandFromRow(r, (k) => this.config.get<string>(k));
      const stored: Record<string, unknown> = {};
      for (const f of COMPANY_EDITABLE) stored[f] = (r as any)[f] ?? null;
      return {
        id: r.id,
        key: r.key,
        active: r.active,
        modules: r.modules.map((m) => m.module).sort((a, c) => rank(a) - rank(c)),
        stored,
        effective: {
          companyName: effective.companyName,
          phone: effective.phone,
          website: effective.website || null,
          websiteUrl: effective.websiteUrl || null,
          emailDomain: effective.email?.domain || null,
          emailFromAddress: effective.email?.fromAddress || null,
          emailFromName: effective.email?.fromName || null,
          filingUrl: effective.filingUrl || null,
          onePagerUrl: effective.onePagerUrl || null,
          aiPersonaName: effective.personaName,
          senderIdText: effective.senderIdText || null,
        },
      };
    });
  }

  /** Save an admin's edit to one company. Only the fields sent change. */
  async update(organizationId: string, role: string | undefined, brandId: string, patch: Record<string, unknown>) {
    if (role !== 'ADMIN') throw new ForbiddenException('Only an admin can change company details.');
    const row = await this.prisma.brand.findFirst({ where: { id: brandId, organizationId } });
    if (!row) throw new NotFoundException('Company not found');
    const data: Record<string, unknown> = {};
    for (const f of COMPANY_EDITABLE) {
      if (patch[f] !== undefined) data[f] = cleanCompanyField(f, patch[f]);
    }
    // The phone is stored in both forms, from whatever was typed.
    if (patch.phone !== undefined) {
      const raw = data.phone as string | null;
      if (raw) {
        const e164 = toE164(raw);
        if (!e164) throw new BadRequestException('Enter the phone as a 10 digit US number.');
        data.phone = prettyNumber(e164);
        data.phoneE164 = e164;
      } else {
        data.phoneE164 = null;
      }
    }
    if (!Object.keys(data).length) throw new BadRequestException('Nothing to change.');
    await this.prisma.brand.update({ where: { id: brandId }, data });
    this.brands.invalidate(organizationId);
    return (await this.settings(organizationId)).find((c) => c.id === brandId);
  }

  /**
   * The companies this login can see in its account, each with the pipelines
   * it runs. Ordered by the first pipeline each company runs, so the company
   * with Property Leads comes first.
   */
  async forUser(userId: string, organizationId: string): Promise<CompanyView[]> {
    const brands = await this.prisma.brand.findMany({
      where: { organizationId, active: true, users: { some: { userId } } },
      include: { modules: { select: { module: true } } },
    });

    const rank = (m: ModuleKey) => MODULE_ORDER.indexOf(m);
    return brands
      .map((b) => ({
        id: b.id,
        key: b.key,
        legalName: b.legalName,
        name: b.shortName || b.legalName,
        modules: b.modules.map((m) => m.module).sort((a, c) => rank(a) - rank(c)),
      }))
      .sort((a, c) => {
        const first = (x: CompanyView) => (x.modules.length ? rank(x.modules[0]) : MODULE_ORDER.length);
        return first(a) - first(c) || a.name.localeCompare(c.name);
      });
  }
}

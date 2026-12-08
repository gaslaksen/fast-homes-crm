import { Injectable, Logger, BadRequestException, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { Brand, BrandKey, brandForLeadSource, brandForNumber } from '../common/company.constants';
import { BrandsService } from '../companies/brands.service';

export interface SendingNumber {
  id: string;
  number: string;
  label: string;
  smsEnabled: boolean;
  voiceEnabled: boolean;
  isDefault: boolean;
  active: boolean;
  sortOrder: number;
  /** The company this number is assigned to in Settings, or null. */
  brandId: string | null;
  /** That company's key ('qchb' | 'digdeeper'), or null when unassigned. */
  brandKey: string | null;
}

/**
 * Which company a sending number belongs to: the one it is assigned to in
 * Settings > Phone Numbers, else (unassigned) the published-number rule in
 * brandForNumber, which knows only each company's one published number.
 * Each company texts under its own A2P campaign, so this decides which
 * leads may be texted from the number and which leads a call or text to it
 * is matched against first.
 */
export function numberBrandKey(n: { number: string; brandKey?: string | null }): BrandKey {
  // Any company it is assigned to, a customer's included. An unassigned
  // number keeps the published-number rule, so a Quick Cash line is never
  // offered for a surplus lead under the wrong carrier registration. A
  // customer's own copy assigns its numbers to its company in Settings.
  if (n.brandKey) return n.brandKey as BrandKey;
  return brandForNumber(n.number).key;
}

/** Last 10 digits, so +17045299523 / 7045299523 / (704) 529-9523 all match. */
export function numberKey(raw: string): string {
  return (raw || '').replace(/\D/g, '').slice(-10);
}

/** "(704) 529-9523" from any 10 or 11 digit form. */
export function prettyNumber(raw: string): string {
  const digits = (raw || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) return raw;
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

/** Normalize user input to E.164. Only US/CA 10 and 11 digit forms are accepted. */
export function toE164(raw: string): string | null {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw?.startsWith('+') && digits.length >= 8) return `+${digits}`;
  return null;
}

/**
 * The org's sending numbers, and the rules for picking one.
 *
 * Both the dialer's caller ID and the SMS "From" resolve through here so there
 * is one list and one set of rules. The central invariant: a number supplied by
 * a client is never used directly, only matched against this list. Anything the
 * browser sends becomes the caller ID / sender on a real carrier, so an
 * unchecked value would let the client send as any number on the account.
 */
@Injectable()
export class PhoneNumbersService {
  private readonly logger = new Logger(PhoneNumbersService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    /** Which company a lead sends as. Optional only so specs can build the service bare. */
    @Optional() private brands?: BrandsService,
  ) {}

  /**
   * Never throws. A missing table or an unreachable database returns an empty
   * list, which makes every caller fall back to TWILIO_PHONE_NUMBER, i.e. the
   * single-number behaviour that existed before this table. Calling and texting
   * must not stop working because a lookup failed.
   */
  async list(opts?: { channel?: 'sms' | 'voice'; includeInactive?: boolean }): Promise<SendingNumber[]> {
    let rows: any[];
    try {
      rows = await this.prisma.phoneNumber.findMany({
        where: {
          ...(opts?.includeInactive ? {} : { active: true }),
          ...(opts?.channel === 'sms' ? { smsEnabled: true } : {}),
          ...(opts?.channel === 'voice' ? { voiceEnabled: true } : {}),
        },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        include: { brand: { select: { key: true } } },
      });
    } catch (err: any) {
      this.logger.error(`Phone number lookup failed, falling back to env: ${err.message}`);
      return [];
    }
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      label: r.label,
      smsEnabled: r.smsEnabled,
      voiceEnabled: r.voiceEnabled,
      isDefault: r.isDefault,
      active: r.active,
      sortOrder: r.sortOrder,
      brandId: r.brandId ?? null,
      brandKey: r.brand?.key ?? null,
    }));
  }

  /**
   * Fallback number for a channel: the one flagged default, else the first
   * listed, else TWILIO_PHONE_NUMBER so a misconfigured table cannot take
   * sending down entirely.
   */
  async defaultFor(channel: 'sms' | 'voice'): Promise<string> {
    const list = await this.list({ channel });
    return (
      list.find((n) => n.isDefault)?.number ||
      list[0]?.number ||
      this.config.get<string>('TWILIO_PHONE_NUMBER') ||
      ''
    );
  }

  /**
   * Match a requested number against the allowlist for a channel. Returns the
   * stored spelling on a hit, and the channel default on a miss. Never throws:
   * a bad request should still place the call or send the text, just from a
   * number we actually own.
   */
  async resolve(requested: string | undefined, channel: 'sms' | 'voice'): Promise<string> {
    const fallback = await this.defaultFor(channel);
    if (!requested) return fallback;

    const list = await this.list({ channel });
    const match = list.find((n) => numberKey(n.number) === numberKey(requested));
    if (!match) {
      this.logger.warn(
        `Rejected ${channel} from-number ${requested} (not an active ${channel} number), using ${fallback}`,
      );
      return fallback;
    }
    return match.number;
  }

  /**
   * Which number to text a given lead from.
   *
   * A lead is only ever texted from its own brand's numbers. Each brand has
   * its own A2P 10DLC campaign and carriers register a text under the
   * campaign of the number it goes out on, so a surplus claimant texted from
   * a Quick Cash number (or a seller from the D.I.G. Deeper number) is a text
   * under the wrong company's registration.
   *
   * Within the brand, threads are sticky: a seller who has been texting (888)
   * keeps seeing (888), because switching mid-conversation splits the thread
   * on their phone and reads like a different company. Order of preference,
   * each only if it is one of the lead's brand numbers:
   *   1. an explicit choice from the composer
   *   2. the number we last texted this lead from, else the one they last
   *      texted us on (skipped when an explicit choice was rejected)
   *   3. the default sending number
   *   4. the brand's own published number
   *   5. any other active number of the brand
   * A thread that started on the other brand's number moves to this one.
   */
  async resolveForLead(leadId: string, requested?: string): Promise<string> {
    const { brand, numbers } = await this.smsNumbersForLead(leadId);
    const ours = (n?: string | null) =>
      n ? numbers.find((o) => numberKey(o.number) === numberKey(n))?.number : undefined;

    if (numbers.length) {
      // A rejected explicit choice goes to the default, not the thread's
      // number: same as before brands, when it went through resolve().
      const rejected = !!requested && !ours(requested);
      if (rejected) {
        this.logger.warn(
          `Rejected sms from-number ${requested} for lead ${leadId}: not an active ${brand.companyName} number`,
        );
      }
      const sticky = await this.stickyNumberFor(leadId);
      const chosen =
        ours(requested) ||
        (rejected ? undefined : ours(sticky)) ||
        numbers.find((n) => n.isDefault)?.number ||
        ours(brand.phoneE164) ||
        numbers[0].number;
      if (sticky && numberKey(sticky) !== numberKey(chosen) && !ours(sticky)) {
        this.logger.log(
          `Lead ${leadId} thread was on ${sticky}, moving to ${chosen} (${brand.companyName})`,
        );
      }
      return chosen;
    }

    // No active SMS number for this brand: Settings is misconfigured. Keep
    // texting working the way it did before brands, loudly.
    this.logger.error(
      `No active SMS number for ${brand.companyName}; lead ${leadId} falls back to the default`,
    );
    if (requested) return this.resolve(requested, 'sms');
    return (await this.stickyNumberFor(leadId)) || this.defaultFor('sms');
  }

  /**
   * The lead's brand and the active SMS numbers that belong to it. Drives the
   * composer's "From" picker as well as resolveForLead, so the picker never
   * offers a number the send would refuse.
   */
  async smsNumbersForLead(leadId: string): Promise<{ brand: Brand; numbers: SendingNumber[] }> {
    const [lead, list] = await Promise.all([
      this.leadSource(leadId),
      this.list({ channel: 'sms' }),
    ]);
    const brand = this.brands ? await this.brands.forLead(lead) : brandForLeadSource(lead.source);
    return { brand, numbers: list.filter((n) => numberBrandKey(n) === brand.key) };
  }

  /** Never throws, like list(): a failed lookup reads as a Quick Cash lead. */
  private async leadSource(leadId: string): Promise<{ source: string | null; organizationId: string | null }> {
    try {
      const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { source: true, organizationId: true } });
      return { source: lead?.source ?? null, organizationId: lead?.organizationId ?? null };
    } catch (err: any) {
      this.logger.error(`Lead source lookup for ${leadId} failed: ${err.message}`);
      return { source: null, organizationId: null };
    }
  }

  /**
   * The number already associated with this lead's thread, if any, and only if
   * it is still an active SMS number. Returns null for a brand-new lead.
   */
  async stickyNumberFor(leadId: string): Promise<string | null> {
    const [lastOutbound, lastInbound] = await Promise.all([
      this.prisma.message.findFirst({
        where: { leadId, direction: 'OUTBOUND' },
        orderBy: { createdAt: 'desc' },
        select: { from: true },
      }),
      this.prisma.message.findFirst({
        where: { leadId, direction: 'INBOUND' },
        orderBy: { createdAt: 'desc' },
        select: { to: true },
      }),
    ]).catch(() => [null, null] as const);

    const candidate = lastOutbound?.from || lastInbound?.to;
    if (!candidate) return null;

    // A number that has since been deactivated must not keep being used.
    const list = await this.list({ channel: 'sms' });
    const match = list.find((n) => numberKey(n.number) === numberKey(candidate));
    return match?.number ?? null;
  }

  // ── CRUD, backing Settings > Phone Numbers ───────────────────────────────

  /** A company id from the client, checked to exist. Blank means unassigned. */
  private async checkedBrandId(brandId?: string | null): Promise<string | null> {
    if (!brandId) return null;
    const brand = await this.prisma.brand.findUnique({ where: { id: brandId }, select: { id: true } });
    if (!brand) throw new BadRequestException('That company does not exist');
    return brand.id;
  }

  async create(input: {
    number: string;
    label?: string;
    smsEnabled?: boolean;
    voiceEnabled?: boolean;
    isDefault?: boolean;
    brandId?: string | null;
  }): Promise<SendingNumber> {
    const e164 = toE164(input.number);
    if (!e164) throw new BadRequestException('Enter a valid US phone number');

    const existing = await this.prisma.phoneNumber.findUnique({ where: { number: e164 } });
    if (existing) throw new BadRequestException('That number is already in the list');

    const count = await this.prisma.phoneNumber.count();
    const row = await this.prisma.phoneNumber.create({
      data: {
        number: e164,
        label: (input.label || '').trim() || prettyNumber(e164),
        smsEnabled: input.smsEnabled ?? true,
        voiceEnabled: input.voiceEnabled ?? true,
        // First number added is the default by definition, otherwise honour the flag.
        isDefault: count === 0 ? true : !!input.isDefault,
        sortOrder: count,
        brandId: await this.checkedBrandId(input.brandId),
      },
    });
    if (row.isDefault) await this.clearOtherDefaults(row.id);
    return (await this.list({ includeInactive: true })).find((n) => n.id === row.id)!;
  }

  async update(
    id: string,
    patch: Partial<{
      label: string;
      smsEnabled: boolean;
      voiceEnabled: boolean;
      isDefault: boolean;
      active: boolean;
      sortOrder: number;
      brandId: string | null;
    }>,
  ): Promise<SendingNumber> {
    const existing = await this.prisma.phoneNumber.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Number not found');

    const data: Record<string, any> = {};
    if (patch.label !== undefined) data.label = String(patch.label).trim().slice(0, 60) || existing.label;
    if (patch.smsEnabled !== undefined) data.smsEnabled = !!patch.smsEnabled;
    if (patch.voiceEnabled !== undefined) data.voiceEnabled = !!patch.voiceEnabled;
    if (patch.active !== undefined) data.active = !!patch.active;
    if (patch.sortOrder !== undefined) data.sortOrder = Number(patch.sortOrder) || 0;
    if (patch.isDefault !== undefined) data.isDefault = !!patch.isDefault;
    if (patch.brandId !== undefined) data.brandId = await this.checkedBrandId(patch.brandId);

    // Deactivating or un-defaulting the default would leave nothing to fall
    // back to, so refuse rather than silently sending from an arbitrary number.
    const losingDefault =
      existing.isDefault && (data.isDefault === false || data.active === false);
    if (losingDefault) {
      throw new BadRequestException(
        'Make another number the default first, then change this one',
      );
    }

    await this.prisma.phoneNumber.update({ where: { id }, data });
    if (data.isDefault) await this.clearOtherDefaults(id);
    return (await this.list({ includeInactive: true })).find((n) => n.id === id)!;
  }

  async remove(id: string): Promise<{ ok: true }> {
    const existing = await this.prisma.phoneNumber.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Number not found');
    if (existing.isDefault) {
      throw new BadRequestException('Make another number the default before removing this one');
    }
    await this.prisma.phoneNumber.delete({ where: { id } });
    return { ok: true };
  }

  private async clearOtherDefaults(keepId: string) {
    await this.prisma.phoneNumber.updateMany({
      where: { id: { not: keepId }, isDefault: true },
      data: { isDefault: false },
    });
  }
}

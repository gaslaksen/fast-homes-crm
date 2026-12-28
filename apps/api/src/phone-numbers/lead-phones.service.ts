import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { textRefusal } from '../text-reach/text-reach.util';
import { PrismaService } from '../prisma/prisma.service';
import { SURPLUS_PERSON_ROLE_LABEL } from '@fast-homes/shared';
import { numberBrandKey, numberKey, toE164, prettyNumber } from './phone-numbers.service';
import { BRANDS, Brand, DIG_DEEPER_BRAND, QCHB_BRAND, brandForLeadSource } from '../common/company.constants';
import { claimantContacts, contactStampPatch } from '../surplus/surplus-contact-stamp.util';

/**
 * One number we hold for a seller. This is the other side of PhoneNumbersService:
 * that one owns the numbers we send *from*, this one the numbers we send *to*.
 */
/** A case person's role as the picker shows it. */
function roleLabel(role?: string | null): string {
  return (SURPLUS_PERSON_ROLE_LABEL as Record<string, string>)[role || ''] || 'Heir';
}

/** "Name <addr>" or a plain address down to the address, lowercased. */
function bareEmail(raw?: string | null): string {
  return String(raw || '').replace(/^.*<([^>]+)>.*$/, '$1').trim().toLowerCase();
}

/** Who an answer typed under a mixed thread goes to. */
export interface ReplyTo {
  /** The number to preselect, or blank when somebody has to pick. */
  selected: string;
  /** The claimant's name on a surplus case, so the composer can say who gets the text. Null on any other lead. */
  claimantName: string | null;
  /** Why nothing is preselected, in words for the composer. */
  pickReason: string | null;
}

export interface LeadPhone {
  /** E.164, ready to hand to the carrier. */
  number: string;
  /** "Primary", "Phone 2", ... */
  label: string;
  /** 'Mobile' | 'Landline' | null, as the skip trace reported it. */
  type: string | null;
  /**
   * The Lead.sellerPhone number. Drip, campaigns and AI auto-response always
   * use this one, so it is the number the seller hears from unprompted.
   */
  isPrimary: boolean;
  /**
   * DncRegistry value when there is a reason not to dial this number, null when
   * it came back clean. Surfaced so the composer and the dialer can warn before
   * a send rather than after: surplus skip traces routinely return numbers
   * flagged federal DNC, TCPA or litigator, and a number offered without the
   * flag is one somebody will dial.
   */
  dnc: string | null;
  /**
   * Tried, and it does not reach this person: disconnected, wrong party, or
   * the claimant said so. Distinct from `dnc`, which is a legal reason not to
   * dial a number that may work perfectly well.
   */
  bad: boolean;
  /**
   * Set when the number belongs to a person on a surplus case rather than the
   * claimant, so a send can keep that person's own compliance footer clock.
   */
  heirId?: string | null;
  /** That person's name, when the number is a person's on a surplus case. */
  personName?: string | null;
  /**
   * Why a text to this number would be refused or should not be sent, in
   * words for the picker, or null when it is clear: flagged on a registry, a
   * bad number, a claimant who opted out or is deceased. The composer never
   * preselects one and does not let it be picked.
   */
  blocked?: string | null;
  /**
   * Why automated texts skip this number (a landline per Twilio Lookup, or
   * texts that do not deliver), or null. A person can still text it by hand.
   */
  noAutoText?: string | null;
}

/**
 * The shape stored in `Lead.badContacts`.
 *
 * Read through the helpers below rather than cast, because the column is JSON
 * and every row written before this feature existed holds null.
 */
export interface BadContacts {
  phones: string[];
  emails: string[];
}

export function badPhonesOf(v: unknown): string[] {
  const b = v as BadContacts | null;
  return Array.isArray(b?.phones) ? b!.phones.filter((x) => typeof x === 'string') : [];
}

export function badEmailsOf(v: unknown): string[] {
  const b = v as BadContacts | null;
  return Array.isArray(b?.emails) ? b!.emails.filter((x) => typeof x === 'string') : [];
}

/** Where a match on an inbound number came from. */
export interface LeadPhoneMatch {
  leadId: string;
  isPrimary: boolean;
  /**
   * Set when the number belongs to a surplus heir or associate rather than to
   * the claimant. The call or text still lands on the claim; the heir row is
   * what gets marked contacted.
   */
  heirId?: string | null;
  /** The heir's role, so a caller can tell an heir from a neighbor. */
  heirRole?: string | null;
}

/**
 * Lead.status for a lead nobody is working: a wholesaling lead closed out, or
 * a surplus claim moved to Dead, which the surplus board mirrors onto the lead.
 */
const DEAD = 'DEAD';

/** Prisma OR clauses matching a ten digit number in a detail table's slots. */
function slotsMatching(ten: string, slots: number): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (let i = 2; i <= slots; i++) out.push({ [`phone${i}`]: ten });
  return out;
}

/**
 * Skip trace attaches up to four numbers to a foreclosure lead and two to a
 * probate lead. Lead.sellerPhone holds the first; the rest live on the detail
 * row. Everything that needs "which numbers does this seller have" reads them
 * through here, so the composer, the dialer and the inbound webhooks agree on
 * one list.
 *
 * Detail phones are stored as bare 10 digits (normalizePhoneDigits at import and
 * skip-trace time). sellerPhone is whatever the source handed us, so every
 * comparison goes through numberKey.
 */
/**
 * Where each pipeline keeps its extra phone slots.
 *
 * Every pipeline hangs its own detail table off Lead and they all store the
 * same thing in almost the same shape, which is exactly the situation that
 * grows four slightly different copies of one function. `promote` had already
 * drifted: it handled foreclosure and probate and threw
 * "not one of this lead's numbers" on any surplus or tax sale number, because
 * those two tables were added after it.
 *
 * One table, consulted by every read and every write.
 */
const DETAIL_RELATIONS = [
  { relation: 'foreclosureDetail', model: 'foreclosureDetail', slots: 4, emails: 0, dnc: false },
  { relation: 'probateDetail', model: 'probateDetail', slots: 2, emails: 0, dnc: false },
  { relation: 'surplusDetail', model: 'surplusDetail', slots: 4, emails: 2, dnc: true },
  { relation: 'taxSaleDetail', model: 'taxSaleDetail', slots: 4, emails: 2, dnc: false },
] as const;

type DetailRelation = (typeof DETAIL_RELATIONS)[number];

/**
 * Lead filters matching a run of digits anywhere in a lead's numbers: the
 * primary, every pipeline's extra slots, and the people on a surplus case.
 * For searches typed as a phone number. Slots are stored as bare digits, so
 * a partial number matches; sellerPhone is E.164, which contains its digits.
 */
export function phoneDigitsWhere(digits: string): Record<string, any>[] {
  if (digits.length < 7) return [];
  const contains = { contains: digits };
  const out: Record<string, any>[] = [{ sellerPhone: contains }];
  for (const r of DETAIL_RELATIONS) {
    const slots: Record<string, any>[] = [];
    for (let i = 2; i <= r.slots; i++) slots.push({ [`phone${i}`]: contains });
    out.push({ [r.relation]: { OR: slots } });
  }
  out.push({
    surplusDetail: {
      heirs: { some: { OR: [1, 2, 3, 4].map((i) => ({ [`phone${i}`]: contains })) } },
    },
  });
  return out;
}

/**
 * The digits of a search typed as a phone number, without a leading country
 * 1, or '' when it is not one. "34132 HYATT RD" is an address, not a number.
 */
export function phoneSearchDigits(q: string): string {
  const d = (q || '').replace(/\D/g, '');
  if (d.length < 7 || d.length < (q || '').replace(/\s/g, '').length - 4) return '';
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

/** A number on file within a few digits of a caller's, and who holds it. */
export interface NearNumberHolder {
  number: string;
  /** How far the last four digits are from the caller's. */
  gap: number;
  leadId: string;
  heirId: string | null;
}

@Injectable()
export class LeadPhonesService {
  private readonly logger = new Logger(LeadPhonesService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Every number on file for a lead, primary first, de-duped. A skip trace
   * often returns the same number twice across slots, and the picker should
   * not offer it twice.
   */
  async listForLead(leadId: string): Promise<LeadPhone[]> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        sellerPhone: true,
        doNotContact: true,
        foreclosureDetail: {
          select: {
            phone1Type: true,
            phone2: true,
            phone2Type: true,
            phone3: true,
            phone3Type: true,
            phone4: true,
            phone4Type: true,
          },
        },
        probateDetail: {
          select: { phone1Type: true, phone2: true, phone2Type: true },
        },
        // Surplus leads carry up to four numbers with a per-number DNC flag.
        // Omitting this is why a surplus conversation only ever offered the
        // primary: the composer shows a picker when there is more than one
        // number, and there never was.
        surplusDetail: {
          select: {
            deceased: true,
            phone1Type: true, phone1Dnc: true,
            phone2: true, phone2Type: true, phone2Dnc: true,
            phone3: true, phone3Type: true, phone3Dnc: true,
            phone4: true, phone4Type: true, phone4Dnc: true,
            // Heirs of a deceased claimant carry their own numbers, and on such
            // a lead those are the only dialable ones, because the claimant is
            // dead. Without them here the composer refuses to text an heir: it
            // rejects any recipient that is not on the lead's own list.
            heirs: {
              select: {
                id: true, name: true, role: true, deceased: true, doNotCall: true,
                phone1: true, phone1Type: true, phone1Dnc: true,
                phone2: true, phone2Type: true, phone2Dnc: true,
                phone3: true, phone3Type: true, phone3Dnc: true,
                phone4: true, phone4Type: true, phone4Dnc: true,
              },
            },
          },
        },
        // Tax sales carry four numbers too. Omitting them had the same effect
        // it had on surplus: the composer only ever offered the primary,
        // because it shows a picker when there is more than one number and
        // there never was.
        taxSaleDetail: {
          select: {
            phone1Type: true,
            phone2: true, phone2Type: true,
            phone3: true, phone3Type: true,
            phone4: true, phone4Type: true,
          },
        },
        badContacts: true,
      },
    });
    if (!lead) return [];

    const f = lead.foreclosureDetail;
    const p = lead.probateDetail;
    const s = lead.surplusDetail;
    const t = lead.taxSaleDetail;
    const badKeys = new Set(
      badPhonesOf(lead.badContacts).map((n) => numberKey(toE164(n) || n)),
    );

    const raw: {
      value: string | null;
      label: string;
      type: string | null;
      dnc: string | null;
      heirId?: string;
      personName?: string;
    }[] = [
      {
        value: lead.sellerPhone,
        label: 'Primary',
        type: f?.phone1Type ?? p?.phone1Type ?? s?.phone1Type ?? t?.phone1Type ?? null,
        dnc: s?.phone1Dnc ?? null,
      },
      {
        value: f?.phone2 ?? p?.phone2 ?? s?.phone2 ?? t?.phone2 ?? null,
        label: 'Phone 2',
        type: f?.phone2Type ?? p?.phone2Type ?? s?.phone2Type ?? t?.phone2Type ?? null,
        dnc: s?.phone2Dnc ?? null,
      },
      {
        value: f?.phone3 ?? s?.phone3 ?? t?.phone3 ?? null,
        label: 'Phone 3',
        type: f?.phone3Type ?? s?.phone3Type ?? t?.phone3Type ?? null,
        dnc: s?.phone3Dnc ?? null,
      },
      {
        value: f?.phone4 ?? s?.phone4 ?? t?.phone4 ?? null,
        label: 'Phone 4',
        type: f?.phone4Type ?? s?.phone4Type ?? t?.phone4Type ?? null,
        dnc: s?.phone4Dnc ?? null,
      },
    ];

    // A DECEASED heir's numbers are deliberately excluded. Their share needs
    // its own estate opened, and offering the number means somebody dials a
    // dead person's line and tells whoever answers about money they are not
    // owed. A do-not-call heir is excluded for the same reason.
    for (const h of s?.heirs || []) {
      if (h.deceased || h.doNotCall) continue;
      for (const i of [1, 2, 3, 4] as const) {
        const num = (h as any)[`phone${i}`];
        if (!num) continue;
        raw.push({
          value: num,
          // Named, because on an estate lead the picker is otherwise a list of
          // numbers with no way to tell who is who. By their role: a neighbor
          // labelled "Heir" reads as somebody entitled to the money.
          label: `${roleLabel(h.role)}: ${h.name}`,
          type: (h as any)[`phone${i}Type`] ?? null,
          dnc: (h as any)[`phone${i}Dnc`] ?? null,
          heirId: h.id,
          personName: h.name,
        });
      }
    }

    const out: LeadPhone[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
      const e164 = r.value ? toE164(r.value) : null;
      if (!e164) continue;
      const key = numberKey(e164);
      if (seen.has(key)) continue;
      seen.add(key);
      const bad = badKeys.has(key);
      // The claimant's own numbers are blocked by the claimant's opt-out or
      // death; a person's never are (their own keep them off the list).
      const blocked = r.dnc
        ? `Flagged ${r.dnc}`
        : bad
          ? 'Bad number'
          : !r.heirId && lead.doNotContact
            ? 'Opted out'
            : !r.heirId && s?.deceased
              ? 'Claimant deceased'
              : null;
      out.push({
        number: e164,
        label: r.label,
        type: r.type,
        isPrimary: r.label === 'Primary',
        dnc: r.dnc,
        bad,
        blocked,
        ...(r.heirId ? { heirId: r.heirId, personName: r.personName ?? null } : {}),
      });
    }
    // What Twilio Lookup and failed deliveries say, for the composer's
    // picker. Never fatal: the list is what matters.
    if (out.length) {
      try {
        const checks = await this.prisma.phoneLineCheck.findMany({
          where: { number: { in: out.map((n) => n.number) } },
        });
        const byNumber = new Map(checks.map((c) => [c.number, c]));
        for (const n of out) n.noAutoText = textRefusal(byNumber.get(n.number));
      } catch (err: any) {
        this.logger.warn(`Line checks for lead ${leadId} not read: ${err.message}`);
      }
    }
    return out;
  }

  /**
   * Resolve the number a send should go to.
   *
   * Unlike caller-ID resolution, an unrecognised value is rejected rather than
   * quietly replaced with the primary: silently redirecting a text to a
   * different person is worse than refusing to send it.
   */
  async resolveTo(leadId: string, requested?: string | null): Promise<string> {
    const numbers = await this.listForLead(leadId);
    if (!numbers.length) {
      throw new BadRequestException('This lead has no phone number on file');
    }
    if (!requested) return numbers[0].number;

    const match = numbers.find((n) => numberKey(n.number) === numberKey(requested));
    if (!match) {
      this.logger.warn(`Rejected to-number ${requested} for lead ${leadId} (not on file)`);
      throw new BadRequestException(
        `${prettyNumber(requested)} is not one of this lead's numbers`,
      );
    }
    return match.number;
  }

  /**
   * The case person this number belongs to on this lead, or null when it is
   * the lead's own. The lead's own slots win, matching how listForLead
   * de-dupes a number held by both.
   */
  async heirIdForNumber(leadId: string, number: string): Promise<string | null> {
    const key = numberKey(number);
    const match = (await this.listForLead(leadId)).find((n) => numberKey(n.number) === key);
    return match?.heirId ?? null;
  }

  /**
   * Promote one of the seller's other numbers to primary, demoting the current
   * primary into the slot it came from. Line types move with their numbers.
   *
   * This matters because manual sends are the only thing that can target a
   * secondary number: drip, campaigns, initial outreach and AI auto-response
   * all read Lead.sellerPhone. Once an agent finds the number that answers,
   * promoting it is what points the automation at it.
   */
  async setPrimary(leadId: string, requested: string): Promise<LeadPhone[]> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        sellerPhone: true,
        foreclosureDetail: {
          select: {
            id: true,
            phone1Type: true,
            phone2: true,
            phone2Type: true,
            phone3: true,
            phone3Type: true,
            phone4: true,
            phone4Type: true,
          },
        },
        probateDetail: {
          select: { id: true, phone1Type: true, phone2: true, phone2Type: true },
        },
      },
    });
    if (!lead) throw new NotFoundException(`Lead ${leadId} not found`);

    const target = numberKey(requested);
    if (!target || target.length !== 10) {
      throw new BadRequestException('Not a valid phone number');
    }
    if (numberKey(lead.sellerPhone || '') === target) {
      return this.listForLead(leadId);
    }

    const f = lead.foreclosureDetail;
    const p = lead.probateDetail;

    // Numbers are stored as bare 10 digits everywhere in these tables, so the
    // demoted primary goes back in the same shape it would have been imported.
    const oldPrimary = numberKey(lead.sellerPhone || '') || null;
    const oldPrimaryType = f?.phone1Type ?? p?.phone1Type ?? null;

    const slots: { field: 'phone2' | 'phone3' | 'phone4'; value: string | null; type: string | null }[] = f
      ? [
          { field: 'phone2', value: f.phone2, type: f.phone2Type },
          { field: 'phone3', value: f.phone3, type: f.phone3Type },
          { field: 'phone4', value: f.phone4, type: f.phone4Type },
        ]
      : p
        ? [{ field: 'phone2', value: p.phone2, type: p.phone2Type }]
        : [];

    const slot = slots.find((s) => numberKey(s.value || '') === target);
    if (!slot) {
      throw new BadRequestException(`${prettyNumber(requested)} is not one of this lead's numbers`);
    }

    const detailPatch = {
      [slot.field]: oldPrimary,
      [`${slot.field}Type`]: oldPrimaryType,
      phone1Type: slot.type,
    };

    await this.prisma.$transaction([
      this.prisma.lead.update({
        where: { id: leadId },
        data: { sellerPhone: target },
      }),
      f
        ? this.prisma.foreclosureDetail.update({ where: { id: f.id }, data: detailPatch })
        : this.prisma.probateDetail.update({ where: { id: p!.id }, data: detailPatch }),
    ]);

    this.logger.log(`Lead ${leadId}: promoted ${prettyNumber(target)} to primary`);
    return this.listForLead(leadId);
  }

  /**
   * Which of the seller's numbers the composer should preselect: the one they
   * last replied from, else the primary. Texting back on the number that
   * answered keeps the thread on the seller's own phone rather than restarting
   * it on a landline nobody picks up.
   */
  async selectedToFor(leadId: string): Promise<string> {
    const numbers = await this.listForLead(leadId);
    if (!numbers.length) return '';
    // An automatic reply goes to whoever just texted, but never to a number
    // that is flagged, bad or opted out.
    const usable = numbers.filter((n) => !n.blocked);
    const replied = await this.lastRepliedFrom(leadId, usable);
    return (replied || usable[0] || numbers[0]).number;
  }

  /**
   * The number the composer preselects, for the person whose conversation is
   * showing: 'claimant', a case person's id, or nothing (Everyone).
   *
   * Only that person's own numbers, the one they last replied from first,
   * and never a blocked one. Everyone means the claimant. When that person
   * has nothing textable the answer is blank and somebody picks, rather than
   * the text quietly going to whoever replied last (Geoff, 2026-12-02). It
   * used to default to the last number that texted in from anyone, so once a
   * son replied the claimant's own thread defaulted to the son.
   */
  async defaultToFor(leadId: string, person?: string | null): Promise<string> {
    const numbers = (await this.listForLead(leadId)).filter((n) => !n.blocked);
    const heirId = person && person !== 'claimant' && person !== 'all' ? person : null;
    const pool = numbers.filter((n) => (heirId ? n.heirId === heirId : !n.heirId));
    if (!pool.length) return '';
    return ((await this.lastRepliedFrom(leadId, pool)) || pool[0]).number;
  }

  /**
   * The composer's To for a thread that mixes everyone on a surplus case (the
   * Inbox, the app's conversation): whoever wrote last, on their own number.
   *
   * The Inbox used to ask for no person, which means the claimant, so an
   * answer typed under a daughter's text went to her father. defaultToFor
   * keeps that rule for the claimant's own thread; this is only for answering
   * the last person who wrote. When they have nothing textable, or cannot be
   * placed on the case, the answer is blank with the reason, and somebody
   * picks. Nobody has written yet means the claimant.
   *
   * Any other lead has one seller and gets defaultToFor, unchanged.
   */
  async replyToFor(leadId: string): Promise<ReplyTo> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        source: true,
        sellerFirstName: true,
        sellerLastName: true,
        sellerEmail: true,
        surplusDetail: {
          select: {
            email2: true,
            heirs: {
              select: {
                id: true, name: true, email1: true, email2: true,
                phone1: true, phone2: true, phone3: true, phone4: true,
              },
            },
          },
        },
      },
    });
    if (lead?.source !== 'SURPLUS') {
      return { selected: await this.defaultToFor(leadId), claimantName: null, pickReason: null };
    }

    const claimantName =
      [lead.sellerFirstName, lead.sellerLastName].filter(Boolean).join(' ').trim() || 'The claimant';
    const heirs = lead.surplusDetail?.heirs || [];
    const [text, email, numbers] = await Promise.all([
      this.prisma.message.findFirst({
        where: { leadId, direction: 'INBOUND' },
        orderBy: { createdAt: 'desc' },
        select: { from: true, heirId: true, createdAt: true },
      }),
      this.prisma.email.findFirst({
        where: { leadId, direction: { equals: 'inbound', mode: 'insensitive' } },
        orderBy: { sentAt: 'desc' },
        select: { fromAddress: true, heirId: true, sentAt: true },
      }),
      this.listForLead(leadId),
    ]);

    // 'claimant', a case person's id, or null when they cannot be placed.
    let writer: string | null = 'claimant';
    if (text && (!email || text.createdAt >= email.sentAt)) {
      const key = numberKey(text.from || '');
      // The number list first: it is what a send files the text under. A
      // person who opted out or died is not on it, so then the row, then
      // the people on the case.
      const listed = numbers.find((n) => numberKey(n.number) === key);
      const holder =
        heirs.find((h) => h.id === text.heirId) ||
        heirs.find((h) => [h.phone1, h.phone2, h.phone3, h.phone4].some((n) => n && numberKey(n) === key));
      writer = listed ? listed.heirId || 'claimant' : holder?.id || null;
    } else if (email) {
      const from = bareEmail(email.fromAddress);
      const holds = (...on: (string | null | undefined)[]) => !!from && on.some((e) => bareEmail(e) === from);
      const holder = heirs.find((h) => h.id === email.heirId);
      writer =
        holder?.id ||
        (holds(lead.sellerEmail, lead.surplusDetail?.email2)
          ? 'claimant'
          : heirs.find((h) => holds(h.email1, h.email2))?.id || null);
    }

    if (!writer) {
      return {
        selected: '',
        claimantName,
        pickReason: 'The last message came from a number or address not on this case. Pick who gets this text.',
      };
    }
    const selected = await this.defaultToFor(leadId, writer);
    const name = writer === 'claimant' ? claimantName : heirs.find((h) => h.id === writer)?.name || 'That person';
    return {
      selected,
      claimantName,
      pickReason: selected
        ? null
        : `${name}${text || email ? ' wrote last and' : ''} has no number that can be texted. Pick who gets this text.`,
    };
  }

  /** The newest of `pool` that texted in on this lead, if any did recently. */
  private async lastRepliedFrom(leadId: string, pool: LeadPhone[]): Promise<LeadPhone | null> {
    if (!pool.length) return null;
    const recent = await this.prisma.message.findMany({
      where: { leadId, direction: 'INBOUND' },
      orderBy: { createdAt: 'desc' },
      select: { from: true },
      take: 25,
    });
    for (const m of recent) {
      const hit = m.from && pool.find((n) => numberKey(n.number) === numberKey(m.from as string));
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Find the lead an inbound message or call belongs to, by any number we hold
   * for it. Primary is checked first so a number shared between two leads (one
   * heir, several properties) resolves to the lead that number actually belongs
   * to rather than to whichever row the OR happened to hit first.
   *
   * `dialled` is our number the text or call came in on. The same person can
   * be a surplus claimant and a seller, and without it the newest lead won
   * whichever line they used: a claimant texting the D.I.G. Deeper number could
   * land on a Quick Cash seller lead and get that company's handling. So the
   * company whose number was dialled is searched first. The D.I.G. Deeper
   * line stops there: it only ever lands on a surplus claim, and a caller with
   * no claim rings as unmatched. A Quick Cash line widens to every lead when
   * it has no match, as before, since older surplus letters went out on it.
   *
   * Within each search a live lead beats a Dead one. One claimant can hold
   * several claims on one number, and the newest used to win even when it had
   * been marked Dead and hidden from the board, so the callback landed where
   * nobody looks. A Dead lead is still matched when it is the only one.
   */
  async findLeadByPhone(phone: string, dialled?: string | null): Promise<LeadPhoneMatch | null> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return null;

    if (numberKey(dialled || '').length === 10) {
      const brand = await this.brandOfOurNumber(dialled as string);
      const inBrand = (await this.matchByPhone(ten, brand, true)) || (await this.matchByPhone(ten, brand, false));
      if (inBrand || brand.key === DIG_DEEPER_BRAND.key) return inBrand;
    }
    return (await this.matchByPhone(ten, undefined, true)) || this.matchByPhone(ten, undefined, false);
  }

  /**
   * The company one of our numbers belongs to: as assigned in Settings, else
   * by the published-number rule. Never throws; a failed lookup uses the rule.
   */
  private async brandOfOurNumber(dialled: string): Promise<Brand> {
    const ten = numberKey(dialled);
    let brandKey: string | null = null;
    try {
      const row = await this.prisma.phoneNumber.findFirst({
        where: { number: { in: [`+1${ten}`, ten, `1${ten}`] } },
        select: { brand: { select: { key: true } } },
      });
      brandKey = row?.brand?.key ?? null;
    } catch (err: any) {
      this.logger.warn(`Company lookup for ${dialled} failed, using the published-number rule: ${err?.message || err}`);
    }
    const key = numberBrandKey({ number: dialled, brandKey });
    // A customer's company is not in the built-in list; only its key is read.
    return BRANDS[key] || ({ key } as Brand);
  }

  /**
   * findLeadByPhone's search, limited to one brand's leads when given one, and
   * to leads not marked Dead when `liveOnly`.
   */
  private async matchByPhone(ten: string, brand: Brand | undefined, liveOnly: boolean): Promise<LeadPhoneMatch | null> {
    // Your two companies split the leads by pipeline: surplus is D.I.G.
    // Deeper, the rest Quick Cash. Any other company (a customer's own copy)
    // runs every pipeline on its numbers, so nothing narrows.
    const inBrand = {
      ...(!brand
        ? {}
        : brand.key === DIG_DEEPER_BRAND.key
          ? { source: 'SURPLUS' }
          : brand.key === QCHB_BRAND.key
            ? { source: { not: 'SURPLUS' } }
            : {}),
      ...(liveOnly ? { status: { not: DEAD } } : {}),
    };

    const primary = await this.prisma.lead.findFirst({
      where: {
        OR: [
          { sellerPhone: `+1${ten}` },
          { sellerPhone: ten },
          { sellerPhone: `1${ten}` },
        ],
        ...inBrand,
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (primary) return { leadId: primary.id, isPrimary: true };

    // The same number spelled some other way, like "(704) 681-2994". A lead
    // edited by hand used to keep whatever was typed, and those leads rang in
    // as an unknown caller.
    const loose = (await this.primaryRowsByDigits(ten)).find(
      (r) =>
        (!brand || ![DIG_DEEPER_BRAND.key, QCHB_BRAND.key].includes(brand.key) || brandForLeadSource(r.source).key === brand.key) &&
        (!liveOnly || r.status !== DEAD),
    );
    if (loose) return { leadId: loose.id, isPrimary: true };

    // Every pipeline's extra slots, off the same table the writes use. The
    // surplus and tax sale slots were missing here, which is how a claimant
    // ringing back from a skip-traced second number arrived as "unknown
    // caller" and was never stamped as a reply.
    const alternate = await this.prisma.lead.findFirst({
      where: {
        OR: DETAIL_RELATIONS.map((r) => ({ [r.relation]: { OR: slotsMatching(ten, r.slots) } })),
        ...inBrand,
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (alternate) return { leadId: alternate.id, isPrimary: false };

    // Heirs and associates only ever sit on surplus claims.
    if (brand && brand.key === QCHB_BRAND.key) return null;

    // A surplus heir or associate calling back from a letter. Their numbers
    // live on their own row, indexed, and the letter's whole purpose is this
    // call, so it has to land on the claim rather than in the unmatched pile.
    const heir = await this.prisma.surplusHeir.findFirst({
      where: {
        OR: [{ phone1: ten }, { phone2: ten }, { phone3: ten }, { phone4: ten }],
        ...(liveOnly ? { surplusDetail: { lead: { status: { not: DEAD } } } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, role: true, surplusDetail: { select: { leadId: true } } },
    });
    if (heir?.surplusDetail?.leadId) {
      return { leadId: heir.surplusDetail.leadId, isPrimary: false, heirId: heir.id, heirRole: heir.role };
    }

    return null;
  }

  /**
   * Why this number must not be dialled or texted, or null when it is clean.
   *
   * Checks the lead's own slots first, then the heirs and associates on a
   * surplus claim, since the panel offers their numbers too. Consulted before
   * a send or a dial rather than after: the flag is a legal reason not to
   * contact a number that may work perfectly well.
   */
  async dncFor(leadId: string, phone: string): Promise<string | null> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return null;
    const own = (await this.listForLead(leadId)).find((p) => numberKey(p.number) === ten);
    if (own) return own.dnc || null;
    const heir = await this.prisma.surplusHeir.findFirst({
      where: {
        surplusDetail: { leadId },
        OR: [{ phone1: ten }, { phone2: ten }, { phone3: ten }, { phone4: ten }],
      },
      select: { phone1: true, phone2: true, phone3: true, phone4: true, phone1Dnc: true, phone2Dnc: true, phone3Dnc: true, phone4Dnc: true },
    });
    if (!heir) return null;
    for (const i of [1, 2, 3, 4]) {
      if (numberKey((heir as any)[`phone${i}`] || '') === ten) return (heir as any)[`phone${i}Dnc`] || null;
    }
    return null;
  }

  /**
   * Who a STOP from this number silences, split by whose number it is.
   *
   * leadIds are leads where the number is the lead's own (the claimant, the
   * seller), so the whole lead goes Do Not Contact. heirIds are people on a
   * surplus case who hold the number: a son texting STOP opts himself out and
   * leaves the claimant, and everyone else on the case, reachable.
   */
  async findOptOutTargets(phone: string): Promise<{ leadIds: string[]; heirIds: string[] }> {
    const { leadIds, heirs } = await this.phoneHolders(phone);
    return { leadIds, heirIds: heirs.map((h) => h.id) };
  }

  /**
   * Every lead reachable on this number. One heir can own several probate
   * properties and one number can sit on several leads, so opt-out has to sweep
   * all of them: a STOP text from any number we hold silences every lead it
   * belongs to, not just the one that happened to be texted.
   */
  async findLeadIdsByPhone(phone: string): Promise<string[]> {
    const { leadIds, heirs } = await this.phoneHolders(phone);
    return Array.from(new Set([...leadIds, ...heirs.map((h) => h.leadId).filter(Boolean) as string[]]));
  }

  /**
   * Numbers on file in the same exchange as `phone` whose last four digits
   * are within `maxGap` of it, but not equal. A household's lines are often
   * consecutive, so a caller on (352) 467-8427 is likely the person we have
   * at 467-8424. Only ever a suggestion: a near number is as often a
   * neighbor. Every comparison is an exact match on a short candidate list,
   * so the slot lookups stay indexed.
   */
  async nearNumberHolders(phone: string, maxGap = 5): Promise<NearNumberHolder[]> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return [];
    const prefix = ten.slice(0, 6);
    const last = parseInt(ten.slice(6), 10);
    const candidates: string[] = [];
    for (let d = -maxGap; d <= maxGap; d++) {
      const n = last + d;
      if (d === 0 || n < 0 || n > 9999) continue;
      candidates.push(prefix + String(n).padStart(4, '0'));
    }
    const gapOf = (num: string) => Math.abs(parseInt(numberKey(num).slice(6), 10) - last);
    const inList = { in: candidates };

    const [leads, heirs] = await Promise.all([
      this.prisma.lead.findMany({
        where: {
          OR: [
            { sellerPhone: { in: candidates.flatMap((c) => [`+1${c}`, c, `1${c}`]) } },
            ...DETAIL_RELATIONS.map((r) => {
              const slots: Record<string, any>[] = [];
              for (let i = 2; i <= r.slots; i++) slots.push({ [`phone${i}`]: inList });
              return { [r.relation]: { OR: slots } };
            }),
          ],
        },
        select: {
          id: true,
          sellerPhone: true,
          ...Object.fromEntries(
            DETAIL_RELATIONS.map((r) => [
              r.relation,
              {
                select: Object.fromEntries(
                  Array.from({ length: r.slots - 1 }, (_, k) => [`phone${k + 2}`, true]),
                ),
              },
            ]),
          ),
        } as any,
        take: 20,
      }),
      this.prisma.surplusHeir.findMany({
        where: { OR: [1, 2, 3, 4].map((i) => ({ [`phone${i}`]: inList })) },
        select: {
          id: true,
          phone1: true,
          phone2: true,
          phone3: true,
          phone4: true,
          surplusDetail: { select: { leadId: true } },
        },
        take: 20,
      }),
    ]);

    const wanted = new Set(candidates);
    const out: NearNumberHolder[] = [];
    for (const l of leads as any[]) {
      const nums = [l.sellerPhone, ...DETAIL_RELATIONS.flatMap((r) => Object.values(l[r.relation] || {}))];
      const hit = nums.map((n) => numberKey(String(n || ''))).find((k) => wanted.has(k));
      if (hit) out.push({ number: hit, gap: gapOf(hit), leadId: l.id, heirId: null });
    }
    for (const h of heirs) {
      const hit = [h.phone1, h.phone2, h.phone3, h.phone4].map((n) => numberKey(n || '')).find((k) => wanted.has(k));
      if (hit && h.surplusDetail?.leadId) out.push({ number: hit, gap: gapOf(hit), leadId: h.surplusDetail.leadId, heirId: h.id });
    }
    return out.sort((a, b) => a.gap - b.gap);
  }

  /** Leads whose own number this is, and case people who hold it. */
  private async phoneHolders(phone: string): Promise<{ leadIds: string[]; heirs: { id: string; leadId: string | null }[] }> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return { leadIds: [], heirs: [] };

    const leads = await this.prisma.lead.findMany({
      where: {
        OR: [
          { sellerPhone: `+1${ten}` },
          { sellerPhone: ten },
          { sellerPhone: `1${ten}` },
          ...DETAIL_RELATIONS.map((r) => ({ [r.relation]: { OR: slotsMatching(ten, r.slots) } })),
        ],
      },
      select: { id: true },
    });
    // A STOP has to reach a lead whose primary is stored formatted too.
    const loose = await this.primaryIdsByDigits(ten);
    const heirs = await this.prisma.surplusHeir.findMany({
      where: { OR: [{ phone1: ten }, { phone2: ten }, { phone3: ten }, { phone4: ten }] },
      select: { id: true, surplusDetail: { select: { leadId: true } } },
    });
    return {
      leadIds: Array.from(new Set([...leads.map((l) => l.id), ...loose])),
      heirs: heirs.map((h) => ({ id: h.id, leadId: h.surplusDetail?.leadId ?? null })),
    };
  }

  /**
   * Every live surplus claim this number belongs to as the claimant's own:
   * the primary or a skip-traced slot, never an heir's or associate's row.
   *
   * One person often holds several claims, each its own lead with the same
   * number on it. A callback or reply lands on one of them, but it reaches the
   * claimant on all of them, so each one is marked as reached. Without this
   * the others kept saying nobody had heard back.
   */
  async liveClaimIdsOnNumber(phone: string): Promise<string[]> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return [];
    const surplus = DETAIL_RELATIONS.find((r) => r.relation === 'surplusDetail')!;
    const exact = await this.prisma.lead.findMany({
      where: {
        source: 'SURPLUS',
        status: { not: DEAD },
        OR: [
          { sellerPhone: `+1${ten}` },
          { sellerPhone: ten },
          { sellerPhone: `1${ten}` },
          { surplusDetail: { OR: slotsMatching(ten, surplus.slots) } },
        ],
      },
      select: { id: true },
    });
    const loose = (await this.primaryRowsByDigits(ten))
      .filter((r) => r.source === 'SURPLUS' && r.status !== DEAD)
      .map((r) => r.id);
    return Array.from(new Set([...exact.map((l) => l.id), ...loose]));
  }

  /**
   * Leads whose sellerPhone holds this number in any spelling, newest first.
   *
   * Lead creation and import store E.164, but older rows and some integrations
   * hold "(704) 681-2994" or "704-681-2994", which the exact match misses.
   * This compares digits only, so it cannot use an index: callers try the
   * exact match first and come here when it misses.
   */
  private async primaryIdsByDigits(ten: string): Promise<string[]> {
    return (await this.primaryRowsByDigits(ten)).map((r) => r.id);
  }

  /**
   * primaryIdsByDigits with each lead's source and status, so a match can stay
   * in one brand and pass over a Dead lead.
   */
  private async primaryRowsByDigits(
    ten: string,
  ): Promise<{ id: string; source: string | null; status?: string | null }[]> {
    return this.prisma.$queryRaw<{ id: string; source: string | null; status: string | null }[]>`
      SELECT id, source, status FROM "leads"
      WHERE right(regexp_replace("sellerPhone", '[^0-9]', '', 'g'), 10) = ${ten}
      ORDER BY "createdAt" DESC`;
  }
  // ─── Editing what we hold ─────────────────────────────────────────────────

  /**
   * Which detail table this lead's extra numbers live in, and its row id.
   *
   * Returns null for a lead with no pipeline detail at all (a plain property
   * lead), which is not an error: those carry only Lead.sellerPhone.
   */
  private async detailFor(
    leadId: string,
  ): Promise<{ spec: DetailRelation; id: string; row: any } | null> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: DETAIL_RELATIONS.reduce(
        (acc, r) => ({ ...acc, [r.relation]: true }),
        {} as Record<string, boolean>,
      ),
    });
    if (!lead) throw new NotFoundException(`Lead ${leadId} not found`);
    for (const spec of DETAIL_RELATIONS) {
      const row = (lead as any)[spec.relation];
      if (row) return { spec, id: row.id, row };
    }
    return null;
  }

  /**
   * The new-contact stamp for a surplus claimant, or nothing for any other
   * pipeline, since only surplus carries the column. Compares what is on file
   * with what is about to be written; see surplus-contact-stamp.util.ts.
   */
  private async claimantStamp(
    leadId: string,
    detail: { spec: DetailRelation; row: any } | null,
    leadAfter: { sellerPhone?: string | null; sellerEmail?: string | null },
    detailAfter: Record<string, any>,
  ): Promise<{ contactInfoUpdatedAt?: Date }> {
    if (detail?.spec.model !== 'surplusDetail') return {};
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: { sellerPhone: true, sellerEmail: true },
    });
    return contactStampPatch(
      claimantContacts(lead, detail.row),
      claimantContacts({ ...lead, ...leadAfter }, { ...detail.row, ...detailAfter }),
    );
  }

  /**
   * Replace the numbers on file, primary first.
   *
   * The whole list is written at once rather than one slot at a time, because
   * the slots are positional: adding a number by writing "the first empty one"
   * races with a skip trace and needs every caller to know how many slots this
   * pipeline has.
   *
   * Anything past the pipeline's slot count is REFUSED rather than silently
   * dropped. A probate lead holds two numbers, and quietly discarding the third
   * a user just typed is the kind of loss nobody notices until they go looking
   * for it.
   */
  async setPhones(
    leadId: string,
    phones: { number: string; type?: string | null }[],
  ): Promise<LeadPhone[]> {
    const clean: { number: string; type: string | null }[] = [];
    const seen = new Set<string>();
    for (const p of phones || []) {
      const key = numberKey(p?.number || '');
      if (!key || key.length !== 10) {
        throw new BadRequestException(`"${p?.number}" is not a valid phone number`);
      }
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push({ number: key, type: p.type || null });
    }

    const detail = await this.detailFor(leadId);
    const capacity = detail ? detail.spec.slots : 1;
    if (clean.length > capacity) {
      throw new BadRequestException(
        `This lead holds at most ${capacity} number${capacity === 1 ? '' : 's'}; ` +
          `remove one before adding another.`,
      );
    }

    const leadPatch: any = { sellerPhone: clean[0] ? `+1${clean[0].number}` : '' };
    const writes: any[] = [this.prisma.lead.update({ where: { id: leadId }, data: leadPatch })];

    if (detail) {
      const detailPatch: any = { phone1Type: clean[0]?.type ?? null };
      for (let i = 2; i <= detail.spec.slots; i += 1) {
        detailPatch[`phone${i}`] = clean[i - 1]?.number ?? null;
        detailPatch[`phone${i}Type`] = clean[i - 1]?.type ?? null;
      }
      Object.assign(detailPatch, await this.claimantStamp(leadId, detail, leadPatch, detailPatch));
      writes.push(
        (this.prisma as any)[detail.spec.model].update({
          where: { id: detail.id },
          data: detailPatch,
        }),
      );
    }

    await this.prisma.$transaction(writes);
    return this.listForLead(leadId);
  }

  /** Every email on file, primary first, de-duped, with its bad flag. */
  async listEmailsForLead(
    leadId: string,
  ): Promise<{ address: string; isPrimary: boolean; bad: boolean }[]> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        sellerEmail: true,
        badContacts: true,
        surplusDetail: { select: { email2: true } },
        taxSaleDetail: { select: { email2: true } },
      },
    });
    if (!lead) return [];
    const bad = new Set(badEmailsOf(lead.badContacts).map((e) => e.toLowerCase()));
    const raw = [lead.sellerEmail, lead.surplusDetail?.email2 ?? lead.taxSaleDetail?.email2];
    const out: { address: string; isPrimary: boolean; bad: boolean }[] = [];
    const seen = new Set<string>();
    raw.forEach((v, i) => {
      const address = String(v || '').trim();
      if (!address || seen.has(address.toLowerCase())) return;
      seen.add(address.toLowerCase());
      out.push({ address, isPrimary: i === 0, bad: bad.has(address.toLowerCase()) });
    });
    return out;
  }

  /** Replace the emails on file, primary first. Same slot rules as phones. */
  async setEmails(leadId: string, emails: string[]): Promise<void> {
    const clean: string[] = [];
    for (const raw of emails || []) {
      const address = String(raw || '').trim();
      if (!address) continue;
      // Deliberately loose. Rejecting anything without a dot in the domain
      // would turn a typo into a refusal to save the other three fields.
      if (!/^[^\s@]+@[^\s@]+$/.test(address)) {
        throw new BadRequestException(`"${address}" is not a valid email address`);
      }
      if (!clean.some((e) => e.toLowerCase() === address.toLowerCase())) clean.push(address);
    }

    const detail = await this.detailFor(leadId);
    const capacity = detail?.spec.emails ? detail.spec.emails : 1;
    if (clean.length > capacity) {
      throw new BadRequestException(
        `This lead holds at most ${capacity} email address${capacity === 1 ? '' : 'es'}.`,
      );
    }

    const writes: any[] = [
      this.prisma.lead.update({
        where: { id: leadId },
        data: { sellerEmail: clean[0] || null },
      }),
    ];
    if (detail && detail.spec.emails > 1) {
      const detailPatch = { email2: clean[1] || null };
      writes.push(
        (this.prisma as any)[detail.spec.model].update({
          where: { id: detail.id },
          data: {
            ...detailPatch,
            ...(await this.claimantStamp(leadId, detail, { sellerEmail: clean[0] || null }, detailPatch)),
          },
        }),
      );
    }
    await this.prisma.$transaction(writes);
  }

  /**
   * Flag a number or an email as one that does not reach this person, or clear
   * the flag.
   *
   * The contact is KEPT, not deleted. Knowing that a number was tried and does
   * not work is worth more than the empty slot, and without the record the next
   * person to open the lead dials it again.
   */
  async flagContact(
    leadId: string,
    value: string,
    bad: boolean,
  ): Promise<BadContacts> {
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: { badContacts: true },
    });
    if (!lead) throw new NotFoundException(`Lead ${leadId} not found`);

    const isEmail = value.includes('@');
    const phones = badPhonesOf(lead.badContacts);
    const emails = badEmailsOf(lead.badContacts);

    if (isEmail) {
      const key = value.trim().toLowerCase();
      const next = emails.filter((e) => e.toLowerCase() !== key);
      if (bad) next.push(value.trim());
      return this.writeBad(leadId, { phones, emails: next });
    }

    const key = numberKey(value);
    if (!key || key.length !== 10) {
      throw new BadRequestException(`"${value}" is not a valid phone number`);
    }
    const next = phones.filter((n) => numberKey(n) !== key);
    if (bad) next.push(key);
    return this.writeBad(leadId, { phones: next, emails });
  }

  private async writeBad(leadId: string, next: BadContacts): Promise<BadContacts> {
    await this.prisma.lead.update({
      where: { id: leadId },
      data: { badContacts: next as any },
    });
    return next;
  }

}

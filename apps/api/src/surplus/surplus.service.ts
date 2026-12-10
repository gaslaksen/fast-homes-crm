import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { OptOutService } from '../opt-out/opt-out.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  LeadSource,
  SurplusStage,
  SurplusClaimantType,
  SurplusType,
  SurplusFundLocation,
  SurplusTier,
  SurplusClaimStatus,
  SURPLUS_QUEUE_LABEL,
  SurplusQueue,
  SURPLUS_QUEUE_RANK,
  surplusCallConnected,
  SurplusDeadReason,
  SURPLUS_DEAD_REASON_LABEL,
  SURPLUS_EXPENSE_KINDS,
  surplusDisbursement,
  surplusFeeScheduleLabel,
  SurplusTraceChannel,
  SURPLUS_TRACE_CHANNEL_LABEL,
  SURPLUS_TIER1_CHANNELS,
  SurplusPersonRole,
  isCountyContactRole,
  SurplusDocumentKind,
  SurplusDocumentStatus,
  surplusDocumentAtLeast,
} from '@fast-homes/shared';
import { CLAIM_STATUS_LABEL } from './surplus-classify.util';
import { nameSearchPlan } from './surplus-name-search.util';
import { leadSearchUrl, messageUrl, platformLabel, socialSearchLinks } from './surplus-social.util';
import { sameClaimantName, traceState, TRACE_MIN_AGE_DAYS } from './surplus-skiptrace.util';
import { caseOutreach, claimOnFile } from './surplus-outreach-gate.util';
import { pauseOffer, shortWindow } from './surplus-windows.util';
import { callOrder } from './surplus-call-order.util';
import { heirRow, phoneTail } from './surplus-heirs.util';
import { badPhonesOf } from '../phone-numbers/lead-phones.service';
import {
  normalizePhoneDigits,
  isoWeekKey,
  touchDayCount,
  splitOwnerName,
} from '../foreclosures/foreclosure-scoring.util';
// Generic list-cell normalizers, written for the probate importer and
// pipeline-agnostic. Imported rather than copied, the same way the probate
// service reuses the foreclosure city/county lookups.
import { cellText, normalizeZip, phoneTypeOf, isoToDate } from '../probate/probate.util';
import {
  surplusUidOf,
  workScore,
  workReason,
  claimantTypeFromText,
  stageFromText,
  tierOf,
  queueOf,
  queueReason,
  queueLabelOf,
  dripTrack,
  isDeceased,
  noticeAge,
  daysSinceSale,
  claimDeadline,
  daysRemaining,
  windowElapsedPct,
  assignmentDeadline,
  assignmentDaysLeft,
  lienWindowOpen,
  sortedLiens,
  totalLiens,
  netToClaimant,
  estFee,
  consideration,
  pctOfGross,
  pctOfNet,
  governingPct,
  canQualify,
  stageGateError,
  deadGateError,
  deadGateMissing,
  stageBlocks,
  StageGateContext,
  complianceGate,
  SurplusLien,
  calendarDayToDate,
  surplusSearchWhere,
  surplusSearchPeopleHits,
  uidClaimant,
} from './surplus.util';
import { caseQuestions, caseSuggestions } from './surplus-questions.util';
import {
  SURPLUS_FLOOR,
  SURPLUS_EARLY_DAYS,
  DISCLOSURE_LABELS,
  courtRecordsUrl,
  ruleFor,
} from './surplus-compliance';
import { DIG_DEEPER_BRAND } from '../common/company.constants';
import { SurplusLeadInput, SurplusListFilters, SurplusPhoneInput } from './surplus.types';
import { SurplusCountiesService, CountyRow } from './surplus-counties.service';
import { SurplusDocumentsService } from './surplus-documents.service';
import { foreignCountry, idiAddressesLeft, nextIdiAddress, splitOneLineUsAddress, SURPLUS_ADDRESS_STATUS } from './surplus-address.util';
import { NO_CONTACTS, claimantContacts, contactStampPatch } from './surplus-contact-stamp.util';
import { SurplusTemplatesService } from './surplus-templates.service';
import { SurplusProgressService } from './surplus-progress.service';
import { isSignedStage } from './surplus-progress.util';
import { clerkContactName } from './surplus-county-readiness.util';
import { LETTER_REPLY_TASK_PREFIX } from './surplus-progress.util';
import { cleanIdiClaimant, idiBatchCode } from './surplus-idi.util';
import { ShortCache } from './short-cache.util';
import { SurplusRowCache, rowStamp } from './surplus-row-cache.util';
import { CASE_CLOCK_FIELDS, clockChangeNote, clockPatch } from './surplus-clock.util';
import { easternMorning } from './surplus-due.util';
import {
  LETTERS_CALL_DAY,
  LETTERS_FROM_DAY,
  LETTERS_RATINGS,
  LETTERS_TO_DAY,
  easternToday,
  inLettersWindow,
  isClaimFiledStage,
  letterDayLabel,
} from './surplus-letters.util';

/** What toRow needs beyond the lead: per-request lookups fetched once. */
interface RowContext {
  counties?: Map<string, CountyRow>;
  /** Active template version per kind, per lower-cased county ('' for the general set), for the stale flag on documents. */
  templateVersions?: Record<string, Record<string, number>>;
}

/**
 * What every surplus read pulls alongside the lead. Heirs, because an Estate
 * claimant's queue depends on whether a living heir is on file. Open tasks,
 * because the board and the panel show the next action and whether it is
 * overdue, and a follow-up nobody can see is a follow-up nobody does.
 */
/** The default letter cadence, per the course: biweekly unless the file says weekly. */
const DEFAULT_LETTER_CADENCE_DAYS = 14;
/** Unanswered standard letters before the panel suggests Priority or FedEx. */
const LETTER_ESCALATE_AFTER = 3;

const LEAD_INCLUDE = {
  surplusDetail: {
    include: {
      heirs: true,
      letters: { orderBy: { mailedAt: 'desc' as const }, take: 10 },
      documents: true,
      expenses: { orderBy: { incurredAt: 'asc' as const } },
      reference: true,
      traceAttempts: { orderBy: { ranAt: 'desc' as const }, take: 50 },
      socialProfiles: { orderBy: { createdAt: 'asc' as const }, include: { heir: { select: { id: true, name: true } } } },
      // The IDI batch this claimant is in and still waiting on, if any, so
      // the Send to IDI queue can say "sent, waiting" and the one-click
      // export leaves them out.
      batchMembers: { where: { result: null }, select: { batch: { select: { number: true } } }, take: 1 },
      // Every address on the claimant's list, so a person IDI missed returns
      // to Send to IDI while one is left untried.
      addresses: true,
    },
  },
  tasks: {
    where: { completed: false },
    orderBy: { dueDate: 'asc' as const },
    take: 3,
    select: { id: true, title: true, dueDate: true, userId: true, user: { select: { firstName: true, lastName: true } } },
  },
  // Who on the team owns the case: the course's Owner field.
  assignedTo: { select: { id: true, firstName: true, lastName: true } },
  // Whether each channel has been TRIED, counted off the records the
  // channels themselves write. The course's rule is that a file is not worked
  // until it has been called, texted, emailed and lettered, and a checkbox
  // somebody ticks would drift from what actually went out.
  _count: {
    select: {
      callLogs: { where: { type: { in: ['twilio_browser', 'ai_outbound'] } } },
      messages: { where: { direction: 'OUTBOUND' } },
      emails: { where: { direction: 'outbound' } },
      // Hand marks from the outreach list: a call or text made off-system
      // and ticked, or a note. Part of the one touches counter.
      surplusTouches: true,
    },
  },
};

/**
 * What the board's row cache compares to decide whether a built row is still
 * good. Narrow on purpose: about 60 ms for 3,000 leads against about 800 ms
 * for LEAD_INCLUDE plus toRow. Covers every input of toRow that has a stamp;
 * see SurplusRowCache for the ones that do not and how they are caught.
 */
const ROW_STAMP_SELECT = {
  id: true,
  updatedAt: true,
  surplusDetail: {
    select: {
      updatedAt: true,
      heirs: { select: { id: true, updatedAt: true }, orderBy: { id: 'asc' as const } },
      _count: {
        select: {
          letters: true,
          documents: true,
          expenses: true,
          traceAttempts: true,
          socialProfiles: true,
          addresses: true,
          batchMembers: { where: { result: null } },
        },
      },
    },
  },
  _count: {
    select: {
      ...LEAD_INCLUDE._count.select,
      tasks: { where: { completed: false } },
    },
  },
};

/** How long a built board row may be reused before it is rebuilt regardless. */
const BOARD_ROW_TTL_MS = 20_000;

const CHANNELS = ['called', 'texted', 'emailed', 'lettered'] as const;
const CONTACT_RANK: Record<string, number> = { not_tapped: 0, tapped: 1, recap_scheduled: 2 };

/** Days after a stage change before its follow-up task comes due. */
/**
 * The follow-up each stage change creates. Where an attorney is engaged the
 * county tasks are addressed to the attorney, per the course: once one is on
 * the case, nobody contacts the clerk directly.
 */
const STAGE_TASK_DAYS: Partial<
  Record<SurplusStage, { title: (name: string, attorney: string | null) => string; days: number }>
> = {
  [SurplusStage.AGREEMENT_SIGNED]: {
    title: (n) => `Book the notary and get ${n}'s package signed`,
    days: 7,
  },
  [SurplusStage.PACKAGE_NOTARIZED]: {
    title: (n, a) => (a ? `Have ${a} file ${n}'s claim with the clerk` : `File ${n}'s claim with the clerk`),
    days: 7,
  },
  [SurplusStage.CLAIM_FILED]: {
    title: (n, a) => (a ? `Ask ${a} where ${n}'s claim stands with the clerk` : `Check with the clerk on ${n}'s claim`),
    days: 21,
  },
  [SurplusStage.AWAITING_DISBURSEMENT]: {
    title: (n, a) =>
      a ? `Ask ${a} when the county will pay ${n}'s claim` : `Check with the clerk on ${n}'s disbursement`,
    days: 30,
  },
  [SurplusStage.CHECK_RECEIVED]: {
    title: (n) => `Tell ${n} the check arrived and start the disbursement report`,
    days: 1,
  },
};

/** The reason string, when it is one of ours. */
function deadReasonOf(raw: unknown): SurplusDeadReason | null {
  return (Object.values(SurplusDeadReason) as string[]).includes(String(raw || ''))
    ? (raw as SurplusDeadReason)
    : null;
}

/** Days after a letter goes out before checking for a reply. */
const LETTER_FOLLOW_UP_DAYS = 14;
/** The course's cadence: a signed claimant hears from us at least this often. */
export const CLAIMANT_UPDATE_DAYS = 30;
/** The county's check clears before the claimant's goes out. */
export const CLEARING_DAYS = 30;
/** Days after the survey goes out before somebody asks after it. */
export const SURVEY_FOLLOW_UP_DAYS = 10;
/** And the county is asked about a filed claim at least this often after the first check. */
export const COUNTY_FOLLOW_UP_DAYS = 30;
/** An unreached claimant with no number gets the free searches run again this often. */
export const TIER1_RECHECK_DAYS = 60;
/** And another letter this long after the last one, when nothing has come back. */
export const REMAIL_DAYS = 90;

const EMPTY_DISCLOSURES = {
  financial: false,
  noAttorneyNeeded: false,
  allConsideration: false,
};

const EMPTY_DOCS = {
  claimForm: false,
  photoId: false,
  proofOwnership: false,
  w9: false,
  feeAgreement: false,
  titleSearch: false,
  deathCert: false,
  letters: false,
};

export interface CreateSurplusResult {
  leadId: string | null;
  created: boolean;
  reason?: string;
  /** On a duplicate: what the existing file is, so an import can say "previously worked". */
  existing?: { stage: string | null; deadReason: string | null; deadAt: Date | null; claimStatus?: string | null };
  /** On a case deleted by hand: when, so an import can say so. */
  suppressedAt?: Date;
  /**
   * The claimant as already on file, when the match was a different spelling
   * of the same person on the same case rather than the name as written.
   */
  variantOf?: string;
}

/**
 * A claimant name that belongs to an organization rather than a person.
 *
 * One definition, used by both the work queue and the name-search plan. They
 * disagreeing would put a claimant in the "find the registered agent" queue
 * while handing them a people-search link, or the reverse.
 */
const ENTITY_NAME =
  /\b(LLC|L\.L\.C|INC|CORP|CORPORATION|COMPANY|LP|LLP|LLLP|LTD|TRUST|ASSOCIATION|CHURCH|BANK|PARTNERS|HOLDINGS)\b/i;

@Injectable()
export class SurplusService {
  private readonly logger = new Logger(SurplusService.name);

  /**
   * The board's headline counts, per organization, for 30 seconds. The
   * numbers can trail a save by up to that long; the list and the rows under
   * them stay live. See ShortCache for why this exists.
   */
  private readonly statsCache = new ShortCache<any>(30_000);

  /** Built board rows per organization. See SurplusRowCache. */
  private readonly boardRows = new Map<string, SurplusRowCache<{ row: any; heirs: any[] }>>();
  /** One board refresh at a time per organization, so simultaneous loads build each row once. */
  private readonly boardLocks = new Map<string, Promise<unknown>>();

  constructor(
    private prisma: PrismaService,
    private counties: SurplusCountiesService,
    private documents: SurplusDocumentsService,
    private templates: SurplusTemplatesService,
    private progress?: SurplusProgressService,
    /** The one opt-out. Optional only so specs can build the service bare. */
    private optOut?: OptOutService,
  ) {}

  private get optOutService(): OptOutService {
    if (!this.optOut) throw new Error('OptOutService is not available');
    return this.optOut;
  }

  // ─── Writing ──────────────────────────────────────────────────────────────

  /**
   * Idempotently create a Lead + SurplusDetail from a normalized row.
   *
   * Two things are unusual here and both are deliberate.
   *
   * First, the Lead's seller fields describe the CLAIMANT, not a homeowner:
   * there is no property to buy, the person is a former owner or an heir with
   * money already sitting at a clerk, and they are who answers the phone. The
   * property fields identify the case, nothing more.
   *
   * Second, this uses raw prisma.lead.create rather than LeadsService.createLead
   * so the initial-outreach scheduler is never invoked, and sets
   * autoRespond=false. Surplus outreach is regulated speech: FS 45.033 governs
   * what may be offered and the required disclosures, so nothing automated goes
   * out until a surplus campaign is written and enrolled by hand.
   *
   * A surplus below SURPLUS_FLOOR is refused at ingestion rather than filtered
   * out of a view: under the floor the fee does not cover the title search and
   * the filing, so the lead should not exist. See surplus-compliance.ts for
   * where the floor currently sits and why it moved.
   */
  async createSurplusLead(
    input: SurplusLeadInput,
    opts: {
      organizationId?: string | null;
      /**
       * Refuse a case somebody deleted by hand. The county poll checks its own
       * tombstones before it gets here; a spreadsheet import (what the bots
       * feed) passes this so a deleted lead does not come back with the next
       * list. Adding a lead by hand leaves it off: typing a case in is a
       * deliberate choice to have it.
       */
      respectSuppression?: boolean;
      /**
       * Also treat a different spelling of a claimant already on the same
       * county and case as that claimant (see `sameClaimantName`). The
       * spreadsheet import passes this: bot lists re-spell names, and each
       * spelling used to come in as a new lead.
       */
      matchNameVariants?: boolean;
    },
  ): Promise<CreateSurplusResult> {
    const organizationId = opts.organizationId || null;

    const address = cellText(input.address);
    const claimant = cellText(input.claimant);
    const county = cellText(input.county);
    if (!claimant) {
      return { leadId: null, created: false, reason: 'no claimant name' };
    }

    const gross = input.grossSurplus ?? null;
    if ((gross || 0) < SURPLUS_FLOOR) {
      return { leadId: null, created: false, reason: 'below the surplus floor' };
    }

    const dedupeUid = surplusUidOf({
      county,
      caseNumber: input.caseNumber,
      parcelId: input.parcelId,
      claimant,
    });
    const existingSelect = { leadId: true, stage: true, deadReason: true, deadAt: true, claimStatus: true, dedupeUid: true } as const;
    let existing = await this.prisma.surplusDetail.findFirst({
      where: { organizationId, dedupeUid },
      select: existingSelect,
    });
    // Same county and case, so the uid differs only in the claimant part.
    // Needs a case or parcel number: without one the prefix is the whole
    // county and the match would be a guess.
    const prefix = dedupeUid.split('|').slice(0, 2).join('|') + '|';
    const canVary = !!opts.matchNameVariants && dedupeUid.split('|')[1] !== '';
    let variantOf: string | undefined;
    if (!existing && canVary) {
      const sameCase = await this.prisma.surplusDetail.findMany({
        where: { organizationId, dedupeUid: { startsWith: prefix } },
        select: existingSelect,
        take: 20,
      });
      existing = sameCase.find((d) => sameClaimantName(uidClaimant(d.dedupeUid || ''), claimant)) || null;
      if (existing) variantOf = uidClaimant(existing.dedupeUid || '');
    }
    if (existing) {
      // Say what the existing file is, so an import can tell "already on
      // the board" from "previously worked and retired" instead of both
      // reading as a silent skip.
      return {
        leadId: existing.leadId,
        created: false,
        reason: 'duplicate',
        existing: {
          stage: existing.stage,
          deadReason: existing.deadReason,
          deadAt: existing.deadAt,
          claimStatus: existing.claimStatus,
        },
        ...(variantOf ? { variantOf } : {}),
      };
    }
    if (opts.respectSuppression) {
      let suppressed = await this.prisma.surplusSuppression.findFirst({
        where: { organizationId, dedupeUid },
        select: { createdAt: true, dedupeUid: true },
      });
      if (!suppressed && canVary) {
        const sameCase = await this.prisma.surplusSuppression.findMany({
          where: { organizationId, dedupeUid: { startsWith: prefix } },
          select: { createdAt: true, dedupeUid: true },
          take: 20,
        });
        suppressed = sameCase.find((d) => sameClaimantName(uidClaimant(d.dedupeUid), claimant)) || null;
        if (suppressed) variantOf = uidClaimant(suppressed.dedupeUid);
      }
      if (suppressed) {
        return {
          leadId: null,
          created: false,
          reason: 'suppressed',
          suppressedAt: suppressed.createdAt,
          ...(variantOf ? { variantOf } : {}),
        };
      }
    }

    const { firstName, lastName } = splitOwnerName(claimant);
    const claimantType = input.claimantType
      ? claimantTypeFromText(input.claimantType)
      : claimantTypeFromText(claimant);
    const stage = input.stage ? stageFromText(input.stage) : SurplusStage.NEW;

    const phones = this.normalizePhones(input.phones);
    const emails = (input.emails || []).map((e) => cellText(e)).filter(Boolean);
    const liens = this.normalizeLiens(input.liens);

    const facts = {
      surplusType: input.surplusType || SurplusType.TAX_DEED,
      fundLocation: input.fundLocation || SurplusFundLocation.CLERK,
      claimantType,
      deceased: !!input.deceased || claimantType === SurplusClaimantType.HEIR_ESTATE,
      heirsRequired: !!input.heirsRequired,
      competingLien: !!input.competingLien,
      grossSurplus: gross,
      liens,
    };

    const lead = await this.prisma.lead.create({
      data: {
        source: LeadSource.SURPLUS,
        status: 'NEW',
        autoRespond: false,
        doNotContact: false,
        // The property that produced the surplus. It identifies the case; it
        // is not something being bought.
        propertyAddress: address || `${county} County surplus claim`,
        propertyCity: cellText(input.city),
        propertyState: cellText(input.state) || 'FL',
        propertyZip: normalizeZip(input.zip),
        // The claimant, the person actually owed the money.
        sellerFirstName: firstName,
        sellerLastName: lastName,
        sellerPhone: phones[0]?.number ? `+1${phones[0].number}` : '',
        sellerEmail: emails[0] || null,
        organizationId,
        sourceMetadata: {
          surplus: true,
          caseNumber: cellText(input.caseNumber) || null,
          county: county || null,
          importBatch: cellText(input.importBatch) || null,
        },
        surplusDetail: {
          create: {
            organizationId,
            dedupeUid,
            importBatch: cellText(input.importBatch) || null,
            county: county || null,
            caseNumber: cellText(input.caseNumber) || null,
            parcelId: cellText(input.parcelId) || null,
            claimantType,
            deceased: facts.deceased,
            heirsRequired: facts.heirsRequired,
            competingLien: facts.competingLien,
            surplusType: facts.surplusType,
            fundLocation: facts.fundLocation,
            saleDate: isoToDate(cellText(input.saleDate)),
            salePrice: input.salePrice ?? null,
            noticeDate: isoToDate(cellText(input.noticeDate)),
            noticeConfirmed: !!input.noticeConfirmed,
            certOfDisbursements: isoToDate(cellText(input.certOfDisbursements)),
            grossSurplus: gross,
            liens: liens as any,
            arrangement: input.arrangement || 'limited_poa',
            totalConsideration: input.totalConsideration ?? 0,
            licensedRepId: input.licensedRepId || null,
            stage,
            tier: tierOf(facts),
            entitlementVerified: false,
            titleSearchComplete: false,
            disclosures: { ...EMPTY_DISCLOSURES },
            docs: { ...EMPTY_DOCS },
            doNotCall: false,
            callNotes: cellText(input.notes) || null,
            touchDays: {},
            touchWeek: isoWeekKey(),
            touchCount: 0,
            phone2: phones[1]?.number || null,
            phone3: phones[2]?.number || null,
            phone4: phones[3]?.number || null,
            phone1Type: phones[0]?.type || null,
            phone2Type: phones[1]?.type || null,
            phone3Type: phones[2]?.type || null,
            phone4Type: phones[3]?.type || null,
            phone1Dnc: phones[0]?.dnc || null,
            phone2Dnc: phones[1]?.dnc || null,
            phone3Dnc: phones[2]?.dnc || null,
            phone4Dnc: phones[3]?.dnc || null,
            email2: emails[1] || null,
            // An import that arrives with numbers is new contact info as of now.
            ...contactStampPatch(NO_CONTACTS, { phones: phones.map((p) => p.number), emails }),
            dncScrubbedAt: isoToDate(cellText(input.dncScrubbedAt)),
            contactMismatch: !!input.contactMismatch,
            mismatchedName: input.mismatchedName || null,
            claimStatus: input.claimStatus || SurplusClaimStatus.UNKNOWN,
            surplusAtNotice: input.surplusAtNotice ?? null,
            mailVerdict: input.mailVerdict || null,
            claimLedger: (input.claimLedger as any) ?? null,
            noticeRecipient: input.noticeRecipient || null,
            ownerMailingStreet: input.ownerMailingStreet || null,
            ownerMailingCity: input.ownerMailingCity || null,
            ownerMailingState: input.ownerMailingState || null,
            ownerMailingZip: input.ownerMailingZip || null,
            ownerMailingCountry: input.ownerMailingCountry || null,
            ownerAddressSource: input.ownerAddressSource || null,
            sourceSystem: input.sourceSystem || null,
            sourceCaseId: input.sourceCaseId || null,
            sourceUrl: input.sourceUrl || null,
            lastPolledAt: input.sourceSystem ? new Date() : null,
          },
        },
      },
      select: { id: true },
    });

    return { leadId: lead.id, created: true };
  }

  private normalizePhones(input?: SurplusPhoneInput[]) {
    return (input || [])
      .map((p) => ({
        number: normalizePhoneDigits(p?.number) || '',
        type: phoneTypeOf(p?.type) || (p?.type ? cellText(p.type) : null),
        dnc: p?.dnc || null,
      }))
      .filter((p) => p.number)
      // Only four fit. Clean numbers are kept ahead of registered ones so a
      // dialable number is never crowded out by one nobody may call.
      .sort((a, b) => (a.dnc ? 1 : 0) - (b.dnc ? 1 : 0))
      .slice(0, 4);
  }

  /** Liens are stored as JSON, so anything malformed is dropped rather than kept. */
  private normalizeLiens(input?: SurplusLien[] | null): SurplusLien[] {
    return (input || [])
      .map((l, i) => ({
        type: cellText(l?.type) || 'Lien',
        holder: cellText(l?.holder),
        amount: Number(l?.amount) || 0,
        priority: Number.isFinite(Number(l?.priority)) ? Number(l.priority) : i + 1,
        governmental: !!l?.governmental,
      }))
      .filter((l) => l.amount > 0);
  }

  /**
   * Apply a card edit. Advancing to Agreement Signed is refused unless the
   * qualification gate is satisfied, because that is the one stage change that
   * commits us to a claim we may not be entitled to file.
   */
  async update(id: string, patch: any, organizationId?: string, userId?: string | null) {
    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        source: LeadSource.SURPLUS,
        ...(organizationId ? { organizationId } : {}),
      },
      // Heirs travel with the detail: an Estate claimant's queue, card and
      // panel all depend on whether a living heir is on file.
      include: LEAD_INCLUDE,
    });
    if (!lead || !lead.surplusDetail) return null;

    const d = lead.surplusDetail;
    const detailPatch: any = {};
    const leadPatch: any = {};

    const passthrough = [
      'county', 'caseNumber', 'parcelId', 'deceased', 'heirsRequired', 'competingLien',
      'surplusType', 'fundLocation', 'noticeConfirmed', 'arrangement', 'licensedRepId',
      'entitlementVerified', 'titleSearchComplete', 'doNotCall', 'callNotes',
      'letterMailedTo',
      'notaryName', 'notaryPhone', 'notaryEmail', 'notarySource', 'notaryNotes', 'notaryAppointmentPlace',
      'attorneyRequired', 'attorneyName', 'attorneyFirm', 'attorneyPhone', 'attorneyEmail', 'attorneySource',
      'attorneyNotes',
      'submissionTrackingNumber', 'submissionSignatureRequired', 'clerkContactName', 'clerkStatusNote',
      'additionalDocsRequested',
      'expensesFromClaimantShare', 'checkSentTrackingNumber',
      'surveyComments',
    ];
    if (patch.surveyScore !== undefined) {
      const n = patch.surveyScore === null ? null : Number(patch.surveyScore);
      if (n !== null && (!Number.isInteger(n) || n < 1 || n > 5)) throw new BadRequestException('The survey score is one to five.');
      detailPatch.surveyScore = n;
    }
    for (const k of ['checkAmount', 'feePercent']) {
      if (patch[k] === undefined) continue;
      const n = patch[k] === null ? null : Number(patch[k]);
      if (n !== null && (!Number.isFinite(n) || n < 0)) throw new BadRequestException(`${k} must be a positive number.`);
      detailPatch[k] = n;
    }
    // A typed percent overrides the agreement's schedule for this claim. It
    // never exceeds a legal cap where one applies: an agreement over it is
    // void, so a percent above the cap is refused rather than clamped.
    if (detailPatch.feePercent != null) {
      const cap = ruleFor(d.surplusType, d.fundLocation)?.feeCap ?? null;
      if (cap != null && detailPatch.feePercent > cap) {
        throw new BadRequestException(`The fee is capped at ${cap} percent for this claim.`);
      }
    }
    // The clearing clock is computed in the same write as the check's
    // arrival, so the stage gate and the check-sent rule below see it even
    // when both dates arrive in one request. Computed in a follow-up update,
    // as before, the gate read a null and let the claimant's check go the
    // same day the county's arrived.
    if (detailPatch.checkReceivedAt && !d.checkReceivedAt) {
      detailPatch.clearingDueAt = new Date(new Date(detailPatch.checkReceivedAt).getTime() + CLEARING_DAYS * 86_400_000);
    }
    if (patch.checkSentMethod !== undefined) {
      const m = patch.checkSentMethod === null ? null : String(patch.checkSentMethod).toLowerCase();
      if (m && !['usps', 'fedex', 'ups', 'in_person'].includes(m)) {
        throw new BadRequestException('The check goes by USPS, FedEx, UPS, or in person.');
      }
      detailPatch.checkSentMethod = m;
    }
    if (patch.submissionMethod !== undefined) {
      const m = patch.submissionMethod === null ? null : String(patch.submissionMethod).toLowerCase();
      if (m && !['usps', 'fedex', 'ups', 'in_person', 'efile'].includes(m)) {
        throw new BadRequestException('Submission method is USPS, FedEx, UPS, in person, or e-file.');
      }
      detailPatch.submissionMethod = m;
    }
    for (const k of passthrough) {
      if (patch[k] !== undefined) detailPatch[k] = patch[k];
    }

    for (const k of ['salePrice', 'grossSurplus', 'totalConsideration']) {
      if (patch[k] !== undefined) detailPatch[k] = patch[k] === null ? null : Number(patch[k]);
    }
    if (patch.letterCadenceDays !== undefined) {
      const n = patch.letterCadenceDays === null ? null : Number(patch.letterCadenceDays);
      if (n !== null && n !== 7 && n !== 14) {
        throw new BadRequestException('Letter cadence is weekly (7) or biweekly (14).');
      }
      detailPatch.letterCadenceDays = n;
    }

    for (const k of ['saleDate', 'noticeDate', 'certOfDisbursements']) {
      if (patch[k] !== undefined) {
        const raw = patch[k] ? String(patch[k]).slice(0, 10) : '';
        const at = raw ? isoToDate(raw) : null;
        if (raw && !at) throw new BadRequestException(`${k} is not a date.`);
        detailPatch[k] = at;
      }
    }
    // A typed notice date is confirmed and locked against the notice reader;
    // a new sale date carries an estimated notice date with it. See clockPatch.
    Object.assign(
      detailPatch,
      clockPatch(d, {
        saleDate: detailPatch.saleDate,
        noticeDate: detailPatch.noticeDate,
        noticeConfirmed: patch.noticeConfirmed,
        noticeConfirmedGiven: patch.noticeConfirmed !== undefined,
      }),
    );
    const clockNote = clockChangeNote(d, detailPatch);
    // Stored at noon UTC like the letter history, so it shows the day it went out.
    if (patch.letterMailedAt !== undefined) {
      detailPatch.letterMailedAt = patch.letterMailedAt ? calendarDayToDate(String(patch.letterMailedAt)) : null;
    }
    // The Letters view's Y/N. A tick keeps the first time and person who
    // checked the address; an untick clears both.
    if (patch.mailingAddressVerified !== undefined) {
      const on = !!patch.mailingAddressVerified;
      if (on && !d.mailingAddressVerifiedAt) {
        detailPatch.mailingAddressVerifiedAt = new Date();
        detailPatch.mailingAddressVerifiedByUserId = userId || null;
      }
      if (!on) {
        detailPatch.mailingAddressVerifiedAt = null;
        detailPatch.mailingAddressVerifiedByUserId = null;
      }
    }

    // The notary's dates keep their time of day: an appointment is at 2pm,
    // not on a day. The agreement date is the gate on the appointment, per
    // the course: the notary signs the instruction sheet before anything is
    // booked, so the document list and the signing order are locked first.
    for (const k of [
      'notaryAgreementSignedAt',
      'notaryAppointmentAt',
      'notarySignedInOrderAt',
      'attorneyEngagedAt',
      'submittedAt',
      'countyAcknowledgedAt',
      'expectedDisbursementAt',
      'checkReceivedAt',
      'disbursementReportSignedAt',
      'checkSentAt',
      'surveySentAt',
      'surveyReturnedAt',
      'surveyBonusPaidAt',
    ]) {
      if (patch[k] === undefined) continue;
      if (patch[k] === null) {
        detailPatch[k] = null;
        continue;
      }
      const at = new Date(patch[k]);
      if (Number.isNaN(at.getTime())) throw new BadRequestException(`${k} is not a date.`);
      detailPatch[k] = at;
    }
    const agreementSignedAt =
      detailPatch.notaryAgreementSignedAt !== undefined ? detailPatch.notaryAgreementSignedAt : d.notaryAgreementSignedAt;
    if (detailPatch.notaryAppointmentAt && !agreementSignedAt) {
      throw new BadRequestException(
        'Book the claimant appointment after the notary has signed the agreement. That locks in the document list and the signing order.',
      );
    }
    // Clearing the letter is now removing the latest one from the history
    // and re-caching from what is left, so a mistaken click leaves nothing
    // behind that reads as if a letter went out.
    if (patch.letterMailedAt === null) {
      const latest = await this.prisma.surplusLetter.findFirst({
        where: { surplusDetailId: d.id },
        orderBy: { mailedAt: 'desc' },
      });
      if (latest) await this.prisma.surplusLetter.delete({ where: { id: latest.id } });
      const prev = await this.prisma.surplusLetter.findFirst({
        where: { surplusDetailId: d.id },
        orderBy: { mailedAt: 'desc' },
      });
      detailPatch.letterMailedAt = prev?.mailedAt || null;
      detailPatch.letterMailedTo = prev?.address || null;
    }

    if (patch.claimantType !== undefined) {
      detailPatch.claimantType = claimantTypeFromText(patch.claimantType);
    }
    if (patch.liens !== undefined) detailPatch.liens = this.normalizeLiens(patch.liens) as any;
    if (patch.disclosures !== undefined) {
      detailPatch.disclosures = { ...(d.disclosures as any), ...patch.disclosures };
    }
    if (patch.docs !== undefined) {
      detailPatch.docs = { ...(d.docs as any), ...patch.docs };
    }

    if (patch.stage !== undefined) {
      const next = stageFromText(patch.stage);
      const after = { ...d, ...detailPatch };
      // The gate is checked against the values being written, so ticking the
      // last checkbox and advancing the stage in one request is allowed.
      const refused = stageGateError(after, next, await this.gateContext(lead, after));
      if (refused) throw new BadRequestException(refused);
      detailPatch.stage = next;
      // Entering Claim Filed is the filing: stamp the date unless one was
      // given, so the county follow-up clock has a start.
      if (next === SurplusStage.CLAIM_FILED && !d.submittedAt && detailPatch.submittedAt === undefined) {
        detailPatch.submittedAt = new Date();
      }
      if (next === SurplusStage.DEAD) {
        // Dead needs a reason. Recorded rather than deleted, so a re-listed
        // case is matched against why it was retired.
        const reason = patch.deadReason !== undefined ? patch.deadReason : d.deadReason;
        if (!deadReasonOf(reason)) {
          throw new BadRequestException('Marking a claim Dead needs a reason: below the floor, deceased with no heirs, competing claim, unresponsive, already assigned, or other.');
        }
        // "Unresponsive" is a claim about the effort, so the effort is checked.
        const note = patch.deadNote !== undefined ? patch.deadNote : d.deadNote;
        const refusedDead = deadGateError(reason, this.deadEffort(lead, d), { on: !!patch.deadOverride, note });
        if (refusedDead) throw new BadRequestException(refusedDead);
        detailPatch.deadReason = reason;
        detailPatch.deadNote = patch.deadNote !== undefined ? (patch.deadNote || '').trim() || null : d.deadNote;
        detailPatch.deadAt = d.stage === SurplusStage.DEAD && d.deadAt ? d.deadAt : new Date();
        leadPatch.status = 'DEAD';
      } else if (d.stage === SurplusStage.DEAD) {
        // Revived. The reason is cleared so the row does not read as dead
        // and alive at once; the timeline still has the history.
        detailPatch.deadReason = null;
        detailPatch.deadNote = null;
        detailPatch.deadAt = null;
        leadPatch.status = 'NEW';
      }
    }

    if (patch.phones !== undefined) {
      const phones = this.normalizePhones(patch.phones);
      leadPatch.sellerPhone = phones[0]?.number ? `+1${phones[0].number}` : '';
      detailPatch.phone2 = phones[1]?.number || null;
      detailPatch.phone3 = phones[2]?.number || null;
      detailPatch.phone4 = phones[3]?.number || null;
      detailPatch.phone1Type = phones[0]?.type || null;
      detailPatch.phone2Type = phones[1]?.type || null;
      detailPatch.phone3Type = phones[2]?.type || null;
      detailPatch.phone4Type = phones[3]?.type || null;
      detailPatch.phone1Dnc = phones[0]?.dnc || null;
      detailPatch.phone2Dnc = phones[1]?.dnc || null;
      detailPatch.phone3Dnc = phones[2]?.dnc || null;
      detailPatch.phone4Dnc = phones[3]?.dnc || null;
      // A hand-entered number has not been scrubbed, and once somebody has
      // supplied the right contact the old mismatch no longer describes it.
      if (patch.dncScrubbedAt === undefined) detailPatch.dncScrubbedAt = null;
      detailPatch.contactMismatch = false;
      detailPatch.mismatchedName = null;
    }
    if (patch.emails !== undefined) {
      const emails = (patch.emails || []).map((e: any) => cellText(e)).filter(Boolean);
      leadPatch.sellerEmail = emails[0] || null;
      detailPatch.email2 = emails[1] || null;
    }
    if (patch.phones !== undefined || patch.emails !== undefined) {
      Object.assign(
        detailPatch,
        contactStampPatch(
          claimantContacts(lead, d),
          claimantContacts({ ...lead, ...leadPatch }, { ...d, ...detailPatch }),
        ),
      );
    }
    // A current address somebody confirmed by hand. It becomes the address
    // letters default to and the skip trace targets, and the 'manual' source
    // keeps the county poll from overwriting it (only machine sources are
    // ever corrected). The address it replaces goes to Notes below.
    let replacedAddress: string | null = null;
    if (patch.ownerMailing !== undefined) {
      const m = patch.ownerMailing || {};
      const street = cellText(m.street);
      if (!street) throw new BadRequestException('The mailing address needs a street.');
      // A whole US address pasted into the street box, with the city left
      // blank, is split so the skip trace and letters can use it.
      const oneLine = !cellText(m.city) ? splitOneLineUsAddress(street) : null;
      detailPatch.ownerMailingStreet = oneLine?.street || street;
      detailPatch.ownerMailingCity = oneLine?.city || cellText(m.city) || null;
      detailPatch.ownerMailingState = (oneLine?.state || cellText(m.state) || '').toUpperCase() || null;
      detailPatch.ownerMailingZip = oneLine?.zip || cellText(m.zip) || null;
      // Only when the edit says: an older client that sends no country must
      // not turn a Canadian address American.
      if (m.country !== undefined) detailPatch.ownerMailingCountry = foreignCountry(cellText(m.country));
      detailPatch.ownerAddressSource = 'manual';
      const label = (s: any) =>
        [
          s.ownerMailingStreet,
          s.ownerMailingCity,
          [s.ownerMailingState, s.ownerMailingZip].filter(Boolean).join(' '),
          s.ownerMailingCountry ?? (m.country === undefined ? d.ownerMailingCountry : null),
        ]
          .filter(Boolean)
          .join(', ');
      const before = d.ownerMailingStreet ? label(d) : '';
      if (before && before !== label(detailPatch)) replacedAddress = before;
      // A different address has not been checked yet, whatever the old one was.
      if (replacedAddress && patch.mailingAddressVerified === undefined) {
        detailPatch.mailingAddressVerifiedAt = null;
        detailPatch.mailingAddressVerifiedByUserId = null;
      }
    }
    if (patch.claimant !== undefined) {
      const { firstName, lastName } = splitOwnerName(patch.claimant);
      leadPatch.sellerFirstName = firstName;
      leadPatch.sellerLastName = lastName;
    }
    // The card's name edit: given names and surname as the person typed them,
    // for a county that printed the name in the wrong order.
    if (patch.claimantName !== undefined) {
      const first = cellText(patch.claimantName?.first);
      const last = cellText(patch.claimantName?.last);
      if (!last) throw new BadRequestException('The claimant needs a last name.');
      leadPatch.sellerFirstName = first;
      leadPatch.sellerLastName = last;
    }
    const renamed =
      (leadPatch.sellerFirstName !== undefined && leadPatch.sellerFirstName !== lead.sellerFirstName) ||
      (leadPatch.sellerLastName !== undefined && leadPatch.sellerLastName !== lead.sellerLastName);

    if (patch.touchDays !== undefined) {
      const week = isoWeekKey();
      if (d.touchWeek && d.touchWeek !== week) {
        detailPatch.touchCount = (d.touchCount || 0) + touchDayCount(d.touchDays);
      }
      detailPatch.touchDays = patch.touchDays;
      detailPatch.touchWeek = week;
      leadPatch.lastTouchedAt = new Date();
    }

    // Tier is cached so the board can sort and count without recomputing over
    // every row, so it has to be rewritten whenever an input to it moves.
    detailPatch.tier = tierOf({ ...d, ...detailPatch } as any);

    // Do not call is written by the one opt-out, which also sets the lead's
    // Do Not Contact, ends the claimant's drips and logs who did it. Only on
    // a real change, so a form that resends the box cannot turn a STOP text
    // into a person's opt-out (which a START could no longer undo).
    const optOutChange =
      patch.doNotCall !== undefined && !!patch.doNotCall !== !!d.doNotCall ? !!patch.doNotCall : null;
    delete detailPatch.doNotCall;

    await this.prisma.lead.update({
      where: { id },
      data: { ...leadPatch, surplusDetail: { update: detailPatch } },
    });
    if (optOutChange !== null) {
      await this.optOutService.setLeadByTeam(id, optOutChange, userId);
    }

    // IDI matches on the name, so a miss under the wrong one says nothing
    // about the address. Those go back to untried for the next batch.
    if (renamed) {
      await this.prisma.surplusAddress
        .updateMany({ where: { surplusDetailId: d.id, status: SURPLUS_ADDRESS_STATUS.miss }, data: { status: SURPLUS_ADDRESS_STATUS.untried } })
        .catch((e: any) => this.logger.warn(`Could not reset IDI misses on ${d.id}: ${e?.message || e}`));
    }

    // The clock belongs to the case, so every claimant on it takes the same
    // dates, as they do when the notice reader writes them.
    const clockShared: Record<string, unknown> = {};
    for (const k of CASE_CLOCK_FIELDS) if (detailPatch[k] !== undefined) clockShared[k] = detailPatch[k];
    if (Object.keys(clockShared).length && d.county && d.caseNumber) {
      await this.prisma.surplusDetail.updateMany({
        where: {
          id: { not: d.id },
          organizationId: d.organizationId,
          county: d.county,
          caseNumber: d.caseNumber,
          lead: { source: LeadSource.SURPLUS },
        },
        data: clockShared,
      });
    }
    if (clockNote) {
      if (userId) {
        await this.prisma.note.create({ data: { leadId: id, userId, content: clockNote } });
      } else {
        await this.prisma.activity.create({ data: { leadId: id, type: 'DATE_CHANGED', description: clockNote } });
      }
    }

    if (replacedAddress) {
      const content = `Mailing address changed. Previous address: ${replacedAddress}`;
      if (userId) {
        await this.prisma.note.create({ data: { leadId: id, userId, content } });
      } else {
        await this.prisma.activity.create({
          data: { leadId: id, type: 'ADDRESS_CHANGED', description: content },
        });
      }
    }

    if (detailPatch.stage && detailPatch.stage !== d.stage) {
      await this.scheduleStageTask(id, detailPatch.stage, userId);
    }

    // The notary's own documents follow the notary's dates, so the document
    // set and the notary section cannot disagree about what has been signed.
    const claimant = `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim() || 'the claimant';
    if (detailPatch.notaryAgreementSignedAt) {
      await this.documents
        .setStatus(id, SurplusDocumentKind.NOTARY_AGREEMENT, { status: SurplusDocumentStatus.SIGNED }, organizationId, userId)
        .catch(() => undefined);
    }
    if (detailPatch.notaryAppointmentAt) {
      const when = new Date(detailPatch.notaryAppointmentAt);
      const label = when.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'America/New_York',
      });
      await this.createTaskAt(id, `Notary appointment with ${claimant}, ${label}`, when, userId);
    }
    if (detailPatch.notarySignedInOrderAt) {
      await this.recordSignedInOrder(id, organizationId, userId);
    }
    // A yes: the notary's sheet signed, an appointment booked, or the stage
    // moved to a signed one. The county has to be ready before it happens.
    if (
      detailPatch.notaryAgreementSignedAt ||
      detailPatch.notaryAppointmentAt ||
      (detailPatch.stage && detailPatch.stage !== d.stage && isSignedStage(detailPatch.stage))
    ) {
      await this.progress?.countyPrep(id, {
        userId,
        how: detailPatch.notaryAppointmentAt ? 'an appointment booked' : detailPatch.notaryAgreementSignedAt ? 'the notary sheet signed' : `the stage set to ${detailPatch.stage}`,
      });
    }

    // The county's check arriving is what Check Received means. The
    // clearing clock starts, the claimant is told within a day, and the
    // fee follows the agreement's schedule unless a percent was typed.
    if (detailPatch.checkReceivedAt && !d.checkReceivedAt) {
      const received = new Date(detailPatch.checkReceivedAt);
      const clearing = detailPatch.clearingDueAt as Date;
      await this.prisma.surplusDetail.update({
        where: { id: d.id },
        data: {
          clearingDueAt: clearing,
          ...((detailPatch.stage || d.stage) === SurplusStage.AWAITING_DISBURSEMENT
            ? { stage: SurplusStage.CHECK_RECEIVED }
            : {}),
        },
      });
      await this.completeOpenTasks(id, [
        `Check with the clerk on ${claimant}'s disbursement`,
        `Ask ${d.attorneyName || 'the attorney'} when the county will pay ${claimant}'s claim`,
      ]);
      await this.prisma.activity.create({
        data: {
          leadId: id,
          userId: userId || undefined,
          type: 'CHECK_RECEIVED',
          description: `The county's check arrived${detailPatch.checkAmount ?? d.checkAmount ? ` for $${Math.round(detailPatch.checkAmount ?? d.checkAmount).toLocaleString('en-US')}` : ''}. Clearing until ${clearing.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`,
          metadata: { receivedAt: received.toISOString(), clearingDueAt: clearing.toISOString() },
        },
      });
      if ((detailPatch.stage || d.stage) === SurplusStage.AWAITING_DISBURSEMENT) {
        await this.scheduleStageTask(id, SurplusStage.CHECK_RECEIVED, userId);
      }
    }

    // The report the claimant signs states the shares, so it cannot be
    // signed over the cap: the API refuses, not just the button in the web.
    if (detailPatch.disbursementReportSignedAt && !d.disbursementReportSignedAt) {
      const calc = this.disbursementFor({ ...d, ...detailPatch });
      if (calc.overCap) {
        const cap = ruleFor(d.surplusType, d.fundLocation)?.feeCap;
        throw new BadRequestException(
          `Total consideration is ${calc.considerationPct}% of the check, over the ${cap}% cap. Reduce the fee or stop passing expenses to the claimant before the report is signed.`,
        );
      }
    }

    // The claimant's check going out is the last act. It is refused until
    // the report is signed, the clearing has passed and the shares are under
    // the cap, and once it goes the shares are frozen on the row and the
    // claim is Paid.
    if (detailPatch.checkSentAt && !d.checkSentAt) {
      const signedAt = detailPatch.disbursementReportSignedAt ?? d.disbursementReportSignedAt;
      if (!signedAt) {
        throw new BadRequestException("Record the claimant signing the disbursement report before sending their check.");
      }
      const clearingDue = detailPatch.clearingDueAt ?? d.clearingDueAt;
      if (clearingDue && new Date(clearingDue).getTime() > Date.now()) {
        throw new BadRequestException(
          `The thirty-day clearing period runs until ${new Date(clearingDue).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}. The check waits for it.`,
        );
      }
      const calc = this.disbursementFor({ ...d, ...detailPatch });
      if (calc.overCap) {
        const cap = ruleFor(d.surplusType, d.fundLocation)?.feeCap;
        throw new BadRequestException(
          `Total consideration is ${calc.considerationPct}% of the check, over the ${cap}% cap. The check cannot go until the shares are under it.`,
        );
      }
      await this.prisma.surplusDetail.update({
        where: { id: d.id },
        data: {
          claimantShare: calc.claimantShare,
          companyShare: calc.companyShare,
          companyNet: calc.companyNet,
          stage: SurplusStage.PAID,
        },
      });
      await this.completeOpenTasks(id, [`Tell ${claimant} the check arrived and start the disbursement report`]);
      // The survey goes out with the check. Ten days later, if it is not
      // back, somebody asks; the course pays a small bonus for a quick one.
      if (!d.surveySentAt && detailPatch.surveySentAt === undefined) {
        await this.prisma.surplusDetail.update({
          where: { id: d.id },
          data: { surveySentAt: new Date(detailPatch.checkSentAt) },
        });
      }
      await this.createTaskOnce(id, `Survey back from ${claimant}?`, SURVEY_FOLLOW_UP_DAYS, userId);
      await this.prisma.activity.create({
        data: {
          leadId: id,
          userId: userId || undefined,
          type: 'CLAIMANT_PAID',
          description: `${claimant}'s check for $${Math.round(calc.claimantShare).toLocaleString('en-US')} sent${detailPatch.checkSentMethod || d.checkSentMethod ? ` by ${String(detailPatch.checkSentMethod || d.checkSentMethod).toUpperCase()}` : ''}. Company share $${Math.round(calc.companyShare).toLocaleString('en-US')}.`,
          metadata: { ...calc, method: detailPatch.checkSentMethod || d.checkSentMethod || null },
        },
      });
    }

    // The survey coming back closes its reminder and is the moment to ask
    // for the reference, so the library grows from day one rather than
    // being collected informally later.
    if (detailPatch.surveyReturnedAt && !d.surveyReturnedAt) {
      await this.completeOpenTasks(id, [`Survey back from ${claimant}?`]);
      await this.prisma.activity.create({
        data: {
          leadId: id,
          userId: userId || undefined,
          type: 'SURVEY_RETURNED',
          description: `${claimant} returned the survey${detailPatch.surveyScore ?? d.surveyScore ? `, ${detailPatch.surveyScore ?? d.surveyScore} of 5` : ''}`,
          metadata: { score: detailPatch.surveyScore ?? d.surveyScore ?? null },
        },
      });
    }

    // The county acknowledging receipt is what Awaiting Disbursement means,
    // so a claim at Claim Filed moves on its own when the date is recorded,
    // and the "check with the clerk" task that was waiting for it closes.
    if (detailPatch.countyAcknowledgedAt && !d.countyAcknowledgedAt) {
      const stageNow = detailPatch.stage || d.stage;
      await this.completeOpenTasks(id, [
        `Check with the clerk on ${claimant}'s claim`,
        `Ask ${d.attorneyName || 'the attorney'} where ${claimant}'s claim stands with the clerk`,
      ]);
      await this.prisma.activity.create({
        data: {
          leadId: id,
          userId: userId || undefined,
          type: 'COUNTY_ACKNOWLEDGED',
          description: `${d.county || 'The county'} acknowledged receipt of ${claimant}'s claim`,
          metadata: { acknowledgedAt: new Date(detailPatch.countyAcknowledgedAt).toISOString() },
        },
      });
      if (stageNow === SurplusStage.CLAIM_FILED) {
        await this.prisma.surplusDetail.update({
          where: { id: d.id },
          data: { stage: SurplusStage.AWAITING_DISBURSEMENT },
        });
        await this.scheduleStageTask(id, SurplusStage.AWAITING_DISBURSEMENT, userId);
      }
    }

    // Engaging an attorney is a rule change on the case, not a note: from
    // here every county contact goes through them. Logged on the timeline
    // so the thread says when it changed, and the open county tasks are
    // re-addressed so nobody picks one up and rings the clerk.
    if (detailPatch.attorneyEngagedAt && !d.attorneyEngagedAt) {
      const who = detailPatch.attorneyName || d.attorneyName || 'the attorney';
      await this.prisma.activity.create({
        data: {
          leadId: id,
          userId: userId || undefined,
          type: 'ATTORNEY_ENGAGED',
          description: `${who} engaged. All contact with the county and the court now goes through them.`,
          metadata: { attorneyName: who, firm: detailPatch.attorneyFirm || d.attorneyFirm || null },
        },
      });
      await this.readdressCountyTasks(id, claimant, who);
    }

    return this.get(id, organizationId);
  }

  /** Open county tasks re-titled to go through the attorney. */
  private async readdressCountyTasks(leadId: string, claimant: string, attorney: string) {
    const open = await this.prisma.task.findMany({ where: { leadId, completed: false } });
    const fileTitle = `File ${claimant}'s claim with the clerk`;
    const checkTitle = `Check with the clerk on ${claimant}'s claim`;
    for (const t of open) {
      if (t.title === fileTitle) {
        await this.prisma.task.update({ where: { id: t.id }, data: { title: `Have ${attorney} file ${claimant}'s claim with the clerk` } });
      } else if (t.title === checkTitle) {
        await this.prisma.task.update({ where: { id: t.id }, data: { title: `Ask ${attorney} where ${claimant}'s claim stands with the clerk` } });
      }
    }
  }

  /**
   * The notary reported everything signed in the printed order. That is the
   * fact the signing gate waits for, so the documents move together: the
   * fee agreement to signed, and the package (POA, direction to pay, county
   * form) to notarized, since each carries a notary block. Only ever
   * upgrades; a document already further along stays.
   */
  private async recordSignedInOrder(leadId: string, organizationId?: string | null, userId?: string | null) {
    const moves: [SurplusDocumentKind, SurplusDocumentStatus][] = [
      [SurplusDocumentKind.FEE_AGREEMENT, SurplusDocumentStatus.SIGNED],
      [SurplusDocumentKind.LIMITED_POA, SurplusDocumentStatus.NOTARIZED],
      [SurplusDocumentKind.LETTER_OF_DIRECTION, SurplusDocumentStatus.NOTARIZED],
      [SurplusDocumentKind.COUNTY_CLAIM_FORM, SurplusDocumentStatus.NOTARIZED],
    ];
    const detail = await this.prisma.surplusDetail.findUnique({
      where: { leadId },
      select: { documents: { select: { kind: true, status: true } } },
    });
    const current = new Map((detail?.documents || []).map((x) => [x.kind, x.status]));
    for (const [kind, status] of moves) {
      if (surplusDocumentAtLeast(current.get(kind), status)) continue;
      await this.documents.setStatus(leadId, kind, { status }, organizationId, userId).catch(() => undefined);
    }
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'NOTARY_SIGNED_IN_ORDER',
        description: 'Notary confirmed every document was signed in the printed order',
        metadata: { moved: moves.map(([k]) => k) },
      },
    });
  }

  /** The disbursement arithmetic for a detail row as it stands, or as it is about to be. */
  private disbursementFor(d: any) {
    const rule = ruleFor(d.surplusType, d.fundLocation);
    const expenses = (d.expenses || []) as any[];
    return surplusDisbursement({
      checkAmount: d.checkAmount,
      feePercent: d.feePercent ?? null,
      expensesTotal: expenses.reduce((s, e) => s + Number(e.amount || 0), 0),
      expensesFromClaimantShare: !!d.expensesFromClaimantShare,
      capPct: rule?.feeCap ?? null,
    });
  }

  /**
   * Put the county clerk on the case as a contact row, from the county
   * card, so a letter or an email to the county is addressed to the clerk
   * and logged as county contact rather than as a relative. One per case;
   * calling it again returns the row that is there.
   */
  async addClerkContact(leadId: string, organizationId?: string | null, userId?: string | null) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      select: { id: true, organizationId: true, surplusDetail: { select: { id: true, county: true, heirs: { select: { id: true, name: true, role: true } } } } },
    });
    const d = lead?.surplusDetail;
    if (!lead || !d) throw new BadRequestException('Surplus lead not found');
    const existing = d.heirs.find((h) => isCountyContactRole(h.role));
    if (existing) return { id: existing.id, name: existing.name, created: false };
    if (!d.county) throw new BadRequestException('The case has no county, so there is no clerk to add.');
    const county = (await this.counties.mapFor(lead.organizationId)).get(String(d.county).toLowerCase()) || null;
    const name = clerkContactName(county, d.county);
    // The clerk address is one line on the card; it goes in the street slot
    // whole so the envelope reads as typed.
    const row = await this.prisma.surplusHeir.create({
      data: {
        surplusDetailId: d.id,
        organizationId: lead.organizationId,
        name,
        role: SurplusPersonRole.CLERK,
        relationship: `${d.county} County Clerk of Court`,
        street: county?.clerkAddress || null,
        phone1: county?.clerkContactPhone ? normalizePhoneDigits(county.clerkContactPhone) || null : null,
        phone1Type: county?.clerkContactPhone ? 'Office' : null,
        email1: county?.clerkContactEmail || null,
        contactStatus: 'not_contacted',
        sourceKind: 'manual',
        addedByUserId: userId || null,
      },
    });
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'NOTE_ADDED',
        description: `${name} added as the county contact on the case.`,
        metadata: { heirId: row.id, role: SurplusPersonRole.CLERK },
      },
    });
    return { id: row.id, name: row.name, created: true };
  }

  /** Every expense on a claim, oldest first. */
  async listExpenses(leadId: string, organizationId?: string | null) {
    const d = await this.detailOf(leadId, organizationId);
    return this.prisma.surplusExpense.findMany({ where: { surplusDetailId: d.id }, orderBy: { incurredAt: 'asc' } });
  }

  async addExpense(
    leadId: string,
    input: { kind: string; amount: number; incurredAt?: string | null; note?: string | null },
    organizationId?: string | null,
    userId?: string | null,
  ) {
    const d = await this.detailOf(leadId, organizationId);
    const kind = String(input.kind || '').trim();
    if (!SURPLUS_EXPENSE_KINDS.some(([k]) => k === kind)) throw new BadRequestException('Pick an expense kind.');
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('The amount must be more than zero.');
    const incurredAt = input.incurredAt ? new Date(input.incurredAt) : new Date();
    if (Number.isNaN(incurredAt.getTime())) throw new BadRequestException('The date could not be read.');
    const row = await this.prisma.surplusExpense.create({
      data: {
        surplusDetailId: d.id,
        organizationId: d.organizationId,
        kind,
        amount,
        incurredAt,
        note: (input.note || '').trim() || null,
        createdByUserId: userId || null,
      },
    });
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'EXPENSE_ADDED',
        description: `Expense: ${SURPLUS_EXPENSE_KINDS.find(([k]) => k === kind)?.[1] || kind}, $${amount.toFixed(2)}`,
        metadata: { kind, amount },
      },
    });
    return row;
  }

  async removeExpense(expenseId: string, organizationId?: string | null) {
    const row = await this.prisma.surplusExpense.findFirst({
      where: { id: expenseId, ...(organizationId ? { organizationId } : {}) },
    });
    if (!row) throw new BadRequestException('Expense not found');
    await this.prisma.surplusExpense.delete({ where: { id: row.id } });
    return { removed: 1 };
  }

  /**
   * The disbursement report for the print page: every expense, the fee per
   * the rule, both shares, and the cap check. Frozen numbers win once the
   * claimant's check has gone; before that it is live.
   */
  async disbursementReport(leadId: string, organizationId?: string | null) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      include: LEAD_INCLUDE,
    });
    if (!lead?.surplusDetail) throw new BadRequestException('Surplus lead not found');
    const d: any = lead.surplusDetail;
    const rule = ruleFor(d.surplusType, d.fundLocation);
    const calc = this.disbursementFor(d);
    const frozen = d.checkSentAt && d.claimantShare != null;
    return {
      claimant: `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim(),
      propertyAddress: [lead.propertyAddress, lead.propertyCity].filter(Boolean).join(', '),
      county: d.county,
      caseNumber: d.caseNumber,
      checkReceivedAt: d.checkReceivedAt,
      checkAmount: d.checkAmount,
      /** The percent typed for this claim, or null when the agreement's schedule applies. */
      feePercentOverride: d.feePercent ?? null,
      feeSchedule: surplusFeeScheduleLabel(),
      capPct: rule?.feeCap ?? null,
      capBasis: rule?.capBasis || null,
      expenses: (d.expenses || []).map((e: any) => ({
        id: e.id,
        kind: e.kind,
        label: SURPLUS_EXPENSE_KINDS.find(([k]) => k === e.kind)?.[1] || e.kind,
        amount: e.amount,
        incurredAt: e.incurredAt,
        note: e.note,
      })),
      expensesFromClaimantShare: !!d.expensesFromClaimantShare,
      ...calc,
      ...(frozen ? { claimantShare: d.claimantShare, companyShare: d.companyShare, companyNet: d.companyNet } : {}),
      frozen: !!frozen,
      reportSignedAt: d.disbursementReportSignedAt,
      clearingDueAt: d.clearingDueAt,
      checkSentAt: d.checkSentAt,
      checkSentMethod: d.checkSentMethod,
      checkSentTrackingNumber: d.checkSentTrackingNumber,
      company: await this.templates
        .senderOf(organizationId)
        .then((c) => ({ name: c.companyName, phone: c.phone }))
        .catch(() => ({ name: DIG_DEEPER_BRAND.companyName, phone: DIG_DEEPER_BRAND.phone })),
      today: new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }),
    };
  }

  private async detailOf(leadId: string, organizationId?: string | null) {
    const d = await this.prisma.surplusDetail.findFirst({
      where: { leadId, ...(organizationId ? { organizationId } : {}) },
      select: { id: true, organizationId: true },
    });
    if (!d) throw new BadRequestException('Surplus lead not found');
    return d;
  }

  /**
   * A search somebody ran by hand: a Google, a Facebook look, a Sunbiz or
   * official-records check, a letter, a professional tracer engaged. The
   * paid database logs itself; this is for the free routes, which are the
   * ones the escalation rule needs proof of.
   */
  async addTraceAttempt(
    leadId: string,
    input: {
      channel: string;
      source?: string | null;
      result: string;
      summary?: string | null;
      cost?: number | null;
      heirId?: string | null;
      ranAt?: string | null;
    },
    organizationId?: string | null,
    userId?: string | null,
  ) {
    const d = await this.detailOf(leadId, organizationId);
    const channel = String(input.channel || '');
    if (!(Object.values(SurplusTraceChannel) as string[]).includes(channel)) {
      throw new BadRequestException('Pick a channel: free search, social, government records, paid database, professional tracer, or mail.');
    }
    const result = String(input.result || '');
    if (!['found', 'nothing', 'mismatch', 'skipped'].includes(result)) {
      throw new BadRequestException('The result is found, nothing, mismatch, or skipped.');
    }
    if (input.heirId) {
      const heir = await this.prisma.surplusHeir.findFirst({ where: { id: input.heirId, surplusDetailId: d.id } });
      if (!heir) throw new BadRequestException('That heir is not on this claim.');
    }
    const ranAt = input.ranAt ? new Date(input.ranAt) : new Date();
    if (Number.isNaN(ranAt.getTime())) throw new BadRequestException('The date could not be read.');
    const row = await this.prisma.surplusTraceAttempt.create({
      data: {
        surplusDetailId: d.id,
        heirId: input.heirId || null,
        organizationId: d.organizationId,
        channel,
        source: (input.source || '').trim() || null,
        result,
        summary: (input.summary || '').trim() || null,
        cost: input.cost != null && Number.isFinite(Number(input.cost)) ? Number(input.cost) : null,
        ranAt,
        byUserId: userId || null,
      },
    });
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'TRACE_ATTEMPT',
        description: `${SURPLUS_TRACE_CHANNEL_LABEL[channel as SurplusTraceChannel]}${row.source ? ` (${row.source})` : ''}: ${result}${row.summary ? `. ${row.summary}` : ''}`,
        metadata: { channel, source: row.source, result, heirId: row.heirId },
      },
    });
    return row;
  }

  async removeTraceAttempt(attemptId: string, organizationId?: string | null) {
    const row = await this.prisma.surplusTraceAttempt.findFirst({
      where: { id: attemptId, ...(organizationId ? { organizationId } : {}) },
    });
    if (!row) throw new BadRequestException('Attempt not found');
    await this.prisma.surplusTraceAttempt.delete({ where: { id: row.id } });
    return { removed: 1 };
  }

  /**
   * The reference library: paid claimants, whether they agreed to be
   * named, and their story. Searchable by county so the nearest one is
   * the one that gets sent. Recoveries is the milestone counter.
   */
  async listReferences(organizationId?: string | null, county?: string | null) {
    const org = organizationId ? { organizationId } : {};
    const [rows, recoveries] = await Promise.all([
      this.prisma.surplusReference.findMany({
        where: { ...org, ...(county ? { county: { equals: county, mode: 'insensitive' } } : {}) },
        orderBy: [{ consented: 'desc' }, { updatedAt: 'desc' }],
        include: { surplusDetail: { select: { leadId: true, stage: true, checkSentAt: true } } },
      }),
      this.prisma.surplusDetail.count({ where: { ...org, stage: SurplusStage.PAID } }),
    ]);
    return {
      recoveries,
      consented: rows.filter((r) => r.consented).length,
      references: rows.map((r) => ({
        id: r.id,
        leadId: r.surplusDetail.leadId,
        claimantName: r.claimantName,
        county: r.county,
        state: r.state,
        consented: r.consented,
        consentedAt: r.consentedAt,
        story: r.story,
        quote: r.quote,
        amountRecovered: r.amountRecovered,
        paidAt: r.surplusDetail.checkSentAt,
        updatedAt: r.updatedAt,
      })),
    };
  }

  /** Create or update the reference for a claim. Consent is a dated fact, never implied. */
  async saveReference(
    leadId: string,
    input: { consented?: boolean; story?: string | null; quote?: string | null; amountRecovered?: number | null },
    organizationId?: string | null,
    userId?: string | null,
  ) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      select: {
        id: true,
        organizationId: true,
        sellerFirstName: true,
        sellerLastName: true,
        surplusDetail: { select: { id: true, county: true, claimantShare: true, reference: true } },
      },
    });
    if (!lead?.surplusDetail) throw new BadRequestException('Surplus lead not found');
    const d = lead.surplusDetail;
    const name = `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim() || 'Claimant';
    const existing = d.reference;
    const consented = input.consented !== undefined ? !!input.consented : existing?.consented ?? false;
    const data = {
      claimantName: name,
      county: d.county,
      consented,
      consentedAt: consented ? existing?.consentedAt || new Date() : null,
      story: input.story !== undefined ? (input.story || '').trim() || null : existing?.story ?? null,
      quote: input.quote !== undefined ? (input.quote || '').trim() || null : existing?.quote ?? null,
      amountRecovered:
        input.amountRecovered !== undefined
          ? input.amountRecovered === null
            ? null
            : Number(input.amountRecovered)
          : existing?.amountRecovered ?? d.claimantShare ?? null,
    };
    const row = existing
      ? await this.prisma.surplusReference.update({ where: { id: existing.id }, data })
      : await this.prisma.surplusReference.create({
          data: { surplusDetailId: d.id, organizationId: lead.organizationId, createdByUserId: userId || null, ...data },
        });
    if (consented && !existing?.consented) {
      await this.prisma.activity.create({
        data: {
          leadId,
          userId: userId || undefined,
          type: 'REFERENCE_CONSENTED',
          description: `${name} agreed to be a reference for future claimants`,
          metadata: { referenceId: row.id },
        },
      });
    }
    return row;
  }

  /** Close open tasks by title, when the thing they waited for has happened. */
  private async completeOpenTasks(leadId: string, titles: string[]) {
    await this.prisma.task.updateMany({
      where: { leadId, completed: false, title: { in: titles } },
      data: { completed: true, completedAt: new Date() },
    });
  }

  /** A task due at an exact time, for an appointment. Idempotent on title. */
  private async createTaskAt(leadId: string, title: string, dueDate: Date, userId?: string | null) {
    const open = await this.prisma.task.findFirst({ where: { leadId, title, completed: false } });
    if (open) return;
    await this.prisma.task.create({ data: { leadId, title, dueDate, userId: userId || undefined } });
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'TASK_CREATED',
        description: `Task created: ${title}`,
        metadata: { title, dueDate: dueDate.toISOString(), auto: true },
      },
    });
  }

  /**
   * What the stage gate reads beyond the three qualification flags: the
   * document statuses, the compliance blocks, and the required documents
   * still missing. Built from the detail as it stands (or as it is about to
   * be written), so the gate and the panel's explanation agree.
   */
  private async gateContext(lead: any, d: any): Promise<StageGateContext> {
    // The county's attorney answer is the default the case inherits, so the
    // gate has to read it here as well as in the row builder.
    const countyRow = d.county
      ? (await this.counties.mapFor(lead.organizationId)).get(String(d.county).toLowerCase()) || null
      : null;
    lead = { ...lead, _countyRow: countyRow };
    const facts = {
      surplusType: d.surplusType,
      fundLocation: d.fundLocation,
      claimantType: d.claimantType,
      deceased: d.deceased,
      heirsRequired: d.heirsRequired,
      grossSurplus: d.grossSurplus,
      liens: (d.liens as SurplusLien[]) || [],
      noticeDate: d.noticeDate,
      noticeConfirmed: d.noticeConfirmed,
      certOfDisbursements: d.certOfDisbursements,
      totalConsideration: d.totalConsideration,
      licensedRepId: d.licensedRepId,
      disclosures: (d.disclosures as Record<string, boolean>) || {},
      entitlementVerified: d.entitlementVerified,
      titleSearchComplete: d.titleSearchComplete,
      stage: d.stage,
    };
    const checklist = this.documents.checklist(d.documents || [], {
      deceased: isDeceased(facts),
      isEntity: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`),
    });
    const docs: Record<string, string> = {};
    for (const doc of d.documents || []) docs[doc.kind] = doc.status;
    return {
      docs,
      complianceBlocks: complianceGate(facts).blocks,
      docsMissing: checklist.missing,
      ...this.attorneyGate(d, lead),
      ...this.countyGate(d, countyRow),
      submissionMethod: d.submissionMethod,
      submissionTrackingNumber: d.submissionTrackingNumber,
      countyAcknowledgedAt: d.countyAcknowledgedAt,
      checkReceivedAt: d.checkReceivedAt,
      disbursementReportSignedAt: d.disbursementReportSignedAt,
      clearingDueAt: d.clearingDueAt,
      checkSentAt: d.checkSentAt,
    };
  }

  /**
   * The county's readiness as the stage gate reads it. A case with no county
   * named is not held (there is nothing to look up); a county not on the
   * list, or one with clerk questions open, holds Agreement Signed.
   */
  private countyGate(d: any, county: CountyRow | null): Pick<StageGateContext, 'countyOnList' | 'countyName' | 'countyUnknowns'> {
    if (!d.county) return {};
    if (!county) return { countyOnList: false, countyName: d.county };
    return { countyOnList: true, countyName: county.name, countyUnknowns: county.unknowns };
  }

  /**
   * Whether this case needs an attorney and has one. The case's own flag
   * wins; otherwise the county's answer applies. Engaged means a person
   * marked them engaged, or at least named them.
   */
  private attorneyGate(d: any, lead: any): { attorneyRequired: boolean; attorneyEngaged: boolean } {
    const county = lead?._countyRow || null;
    const required = d.attorneyRequired ?? county?.attorneyRequired ?? false;
    return { attorneyRequired: !!required, attorneyEngaged: !!(d.attorneyEngagedAt || d.attorneyName) };
  }

  /**
   * The follow-up a stage change creates, so a deadline is a dated task and
   * not a memory. Idempotent on title: moving a claimant back and forward
   * does not stack reminders. The task has no owner when the change came from
   * ingestion; a person's change is theirs to chase.
   */
  private async scheduleStageTask(leadId: string, stage: string, userId?: string | null) {
    const rule = STAGE_TASK_DAYS[stage as SurplusStage];
    if (!rule) return;
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        sellerFirstName: true,
        sellerLastName: true,
        surplusDetail: { select: { attorneyName: true, attorneyEngagedAt: true } },
      },
    });
    const name = `${lead?.sellerFirstName || ''} ${lead?.sellerLastName || ''}`.trim() || 'the claimant';
    const attorney =
      lead?.surplusDetail?.attorneyEngagedAt || lead?.surplusDetail?.attorneyName
        ? lead.surplusDetail.attorneyName || 'the attorney'
        : null;
    await this.createTaskOnce(leadId, rule.title(name, attorney), rule.days, userId);
  }

  private async createTaskOnce(
    leadId: string,
    title: string,
    days: number,
    userId?: string | null,
    heirId?: string | null,
  ) {
    const open = await this.prisma.task.findFirst({ where: { leadId, title, completed: false } });
    if (open) return;
    const dueDate = easternMorning(days);
    await this.prisma.task.create({
      data: { leadId, title, dueDate, userId: userId || undefined, heirId: heirId || null },
    });
    await this.prisma.activity.create({
      data: {
        leadId,
        userId: userId || undefined,
        type: 'TASK_CREATED',
        description: `Task created: ${title}`,
        metadata: { title, dueDate: dueDate.toISOString(), auto: true },
      },
    });
  }

  /**
   * Move several claimants to one stage at once, for clearing a board.
   *
   * Separate from update() so marking forty leads dead is one round trip rather
   * than forty, and so the stage is validated once against the enum instead of
   * trusting whatever the client sent.
   */
  /**
   * Record that a letter went out to each of these claimants. One call serves
   * the panel (one id) and the board's bulk action (a rack of them).
   *
   * The envelope address defaults to where the clerk wrote to the owner, per
   * CLAIMANT, because co-owners are routinely at different addresses and the
   * whole point of the record is which address has been written to. A note is
   * added to the lead as well, so the mailing shows in the timeline beside
   * every call and text and the team's habit of logging it there keeps working.
   */
  async markLetterMailed(
    ids: string[],
    opts: {
      mailedAt?: string | null;
      address?: string | null;
      note?: string | null;
      /** 'standard' | 'priority' | 'fedex' */
      mailType?: string | null;
      trackingNumber?: string | null;
      /** SurplusTemplateKind, when the letter came off a template. */
      templateKind?: string | null;
      templateVersion?: number | null;
      recipientName?: string | null;
      /** The envelope went to this heir rather than the claimant. One id only. */
      heirId?: string | null;
    },
    userId?: string | null,
    organizationId?: string | null,
  ) {
    const where: any = { id: { in: ids }, source: LeadSource.SURPLUS };
    if (organizationId) where.organizationId = organizationId;
    const leads = await this.prisma.lead.findMany({
      where,
      select: {
        id: true,
        organizationId: true,
        sellerFirstName: true,
        sellerLastName: true,
        surplusDetail: {
          select: {
            id: true,
            ownerMailingStreet: true,
            ownerMailingCity: true,
            ownerMailingState: true,
            ownerMailingZip: true,
            ownerMailingCountry: true,
            heirs: { select: { id: true, name: true, street: true, city: true, state: true, zip: true } },
          },
        },
      },
    });
    if (!leads.length) return { updated: 0 };

    const mailType = ['standard', 'priority', 'fedex'].includes(String(opts.mailType || ''))
      ? String(opts.mailType)
      : 'standard';

    const mailedAt = (opts.mailedAt && calendarDayToDate(String(opts.mailedAt))) || new Date();
    // Eastern, where the team is: a bulk mark at 9pm is today's letter, not tomorrow's.
    const dateLabel = mailedAt.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'America/New_York',
    });

    let updated = 0;
    for (const lead of leads) {
      const d = lead.surplusDetail;
      if (!d) continue;
      const claimantName = `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim();
      // An heir's envelope goes to the heir's own address off the filing, not
      // the dead claimant's, and is recorded against the heir.
      const heir = opts.heirId ? d.heirs.find((h) => h.id === opts.heirId) || null : null;
      const defaultAddress = heir
        ? [heir.street, heir.city, [heir.state, heir.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
        : [
            d.ownerMailingStreet,
            d.ownerMailingCity,
            [d.ownerMailingState, d.ownerMailingZip].filter(Boolean).join(' '),
            d.ownerMailingCountry,
          ]
            .filter(Boolean)
            .join(', ');
      const address = (opts.address || '').trim() || defaultAddress || null;
      const recipientName = (opts.recipientName || '').trim() || heir?.name || claimantName || null;

      await this.prisma.surplusLetter.create({
        data: {
          surplusDetailId: d.id,
          heirId: heir?.id || null,
          organizationId: lead.organizationId,
          mailedAt,
          recipientName,
          address,
          templateKind: opts.templateKind || null,
          templateVersion: opts.templateVersion ?? null,
          mailType,
          trackingNumber: (opts.trackingNumber || '').trim() || null,
          note: (opts.note || '').trim() || null,
          sentByUserId: userId || null,
        },
      });
      // The cache the queue reads: the latest envelope, whoever it went to.
      // A letter to an heir still parks the claim in Letter sent, since it
      // is the same claim waiting on the same reply.
      await this.prisma.surplusDetail.update({
        where: { id: d.id },
        data: {
          letterMailedAt: mailedAt,
          letterMailedTo: address,
          // A letter to the claimant themselves is an update to the claimant.
          ...(heir ? {} : { lastClaimantUpdateAt: mailedAt }),
        },
      });
      updated += 1;

      // A letter in the post is a promise to check for a reply. Two weeks is
      // the course's cadence, and past it the claimant is due another one.
      // A letter to a relative is that relative's follow-up, in their name.
      const name =
        (heir ? recipientName : null) ||
        `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim() ||
        'the claimant';
      await this.createTaskOnce(
        lead.id,
        `${LETTER_REPLY_TASK_PREFIX}${name}`,
        LETTER_FOLLOW_UP_DAYS,
        userId,
        heir?.id || null,
      );
      // Mailing the first letter is a touch: an unowned case goes to the mailer.
      await this.progress?.owned(lead.id, userId, 'first letter');

      if (userId) {
        const extra = (opts.note || '').trim();
        await this.prisma.note.create({
          data: {
            leadId: lead.id,
            userId,
            content:
              `Letter mailed ${dateLabel}` +
              (recipientName && recipientName !== claimantName ? ` to ${recipientName}` : '') +
              (address ? ` at ${address}` : ', address not recorded') +
              (mailType !== 'standard' ? ` by ${mailType === 'fedex' ? 'FedEx' : 'Priority Mail'}` : '') +
              (opts.trackingNumber ? `, tracking ${String(opts.trackingNumber).trim()}` : '') +
              (extra ? `. ${extra}` : ''),
          },
        });
      }
    }
    return { updated, mailedAt };
  }

  /**
   * The Letter sent checkbox on the panel header, for one claimant.
   *
   * Ticking it records a letter dated today exactly as "Letter mailed" does
   * (the letter history, the queue's cache, the reply task, the note) and logs
   * a Lettered touch on the Activity timeline. Unticking clears the date on
   * the file and logs that on the timeline too, but keeps every letter in the
   * history: the owner wants the record, not a quiet undo.
   */
  async setLetterSent(leadId: string, sent: boolean, organizationId?: string | null, userId?: string | null) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      select: {
        id: true,
        sellerFirstName: true,
        sellerLastName: true,
        surplusDetail: { select: { id: true, letterMailedAt: true, letterMailedTo: true } },
      },
    });
    const d = lead?.surplusDetail;
    if (!lead || !d) throw new BadRequestException('Surplus lead not found');
    const claimant = `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim() || 'the claimant';

    if (sent) {
      // A second click, or two people ticking at once, is not a second letter.
      if (d.letterMailedAt) return { sent: true, letterMailedAt: d.letterMailedAt, letterMailedTo: d.letterMailedTo };
      const { mailedAt } = await this.markLetterMailed([lead.id], { mailedAt: easternToday() }, userId, organizationId);
      const fresh = await this.prisma.surplusDetail.findUnique({
        where: { id: d.id },
        select: { letterMailedAt: true, letterMailedTo: true },
      });
      const at = fresh?.letterMailedAt || mailedAt || new Date();
      await this.prisma.activity.create({
        data: {
          leadId: lead.id,
          userId: userId || null,
          type: 'LETTERED',
          description:
            `Lettered: letter sent ${letterDayLabel(at)} to ${claimant}` +
            (fresh?.letterMailedTo ? ` at ${fresh.letterMailedTo}` : ''),
          metadata: { letterMailedAt: at, letterMailedTo: fresh?.letterMailedTo || null },
        },
      });
      // A letter is a touch, the same as a call or text logged by hand.
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: { touchCount: { increment: 1 }, lastTouchedAt: new Date() },
      });
      return { sent: true, letterMailedAt: at, letterMailedTo: fresh?.letterMailedTo || null };
    }

    if (!d.letterMailedAt) return { sent: false, letterMailedAt: null, letterMailedTo: null };
    const was = letterDayLabel(d.letterMailedAt);
    await this.prisma.surplusDetail.update({
      where: { id: d.id },
      data: { letterMailedAt: null, letterMailedTo: null },
    });
    await this.prisma.activity.create({
      data: {
        leadId: lead.id,
        userId: userId || null,
        type: 'LETTER_UNCHECKED',
        description: `Letter sent unchecked for ${claimant} (was ${was}). The letter history is kept.`,
        metadata: { letterMailedAt: d.letterMailedAt, letterMailedTo: d.letterMailedTo || null },
      },
    });
    if (userId) {
      await this.prisma.note.create({
        data: {
          leadId: lead.id,
          userId,
          content: `Letter sent unchecked (was ${was}). The letter stays in the history.`,
        },
      });
    }
    return { sent: false, letterMailedAt: null, letterMailedTo: null };
  }

  /**
   * Put a file on hold with a reason, or release it. A held file drops into
   * the On hold queue and its drips wait (see CampaignExecutionService).
   * Both directions leave a note, so the history says who held it and why.
   */
  async setHold(
    leadId: string,
    hold: { on: boolean; reason?: string | null; until?: string | null },
    organizationId?: string | null,
    userId?: string | null,
  ) {
    const d = await this.prisma.surplusDetail.findFirst({
      where: { leadId, ...(organizationId ? { organizationId } : {}) },
      select: { id: true, heldAt: true, holdReason: true },
    });
    if (!d) throw new BadRequestException('Surplus lead not found');
    const reason = String(hold.reason || '').trim();
    if (hold.on && !reason) throw new BadRequestException('Say why the file is on hold.');
    // A revisit date makes the hold a pause, which the daily cadence ends.
    const until = hold.on && hold.until ? calendarDayToDate(hold.until) : null;
    if (hold.on && hold.until && !until) throw new BadRequestException('The revisit date is not a date.');
    if (until && until.getTime() <= Date.now()) throw new BadRequestException('The revisit date has to be in the future.');
    await this.prisma.surplusDetail.update({
      where: { id: d.id },
      data: hold.on
        ? { heldAt: d.heldAt || new Date(), holdReason: reason, heldByUserId: userId || null, holdUntil: until }
        : { heldAt: null, holdReason: null, heldByUserId: null, holdUntil: null },
    });
    if (userId && (hold.on || d.heldAt)) {
      const day = until ? until.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : null;
      await this.prisma.note.create({
        data: {
          leadId,
          userId,
          content: hold.on
            ? day
              ? `Paused until ${day}: ${reason}`
              : `Put on hold: ${reason}`
            : `Released from hold${d.holdReason ? ` (was: ${d.holdReason})` : ''}.`,
        },
      });
    }
    return { heldAt: hold.on ? d.heldAt || new Date() : null, holdReason: hold.on ? reason : null, holdUntil: until };
  }

  /**
   * Give the case an owner on the team, or take it away. The course's Owner
   * field, stored on the lead's assignee, which surplus had never used.
   */
  async setOwner(leadId: string, userId: string | null, organizationId?: string | null, byUserId?: string | null) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      select: { id: true, assignedToUserId: true },
    });
    if (!lead) throw new BadRequestException('Surplus lead not found');
    let name: string | null = null;
    if (userId) {
      const user = await this.prisma.user.findFirst({
        where: { id: userId, ...(organizationId ? { organizationId } : {}) },
        select: { firstName: true, lastName: true },
      });
      if (!user) throw new BadRequestException('That person is not on the team.');
      name = `${user.firstName || ''} ${user.lastName || ''}`.trim();
    }
    if (lead.assignedToUserId === userId) return { ownerId: userId, ownerName: name };
    await this.prisma.lead.update({ where: { id: leadId }, data: { assignedToUserId: userId } });
    if (byUserId) {
      await this.prisma.note.create({
        data: { leadId, userId: byUserId, content: userId ? `Owner set to ${name}.` : 'Owner cleared.' },
      });
    }
    return { ownerId: userId, ownerName: name };
  }

  /**
   * Set the case's next action: a dated task with a person on it. With a
   * taskId it rewrites that task in place, so changing the next action does
   * not leave the old one behind looking done or still open.
   */
  async setNextAction(
    leadId: string,
    body: { taskId?: string | null; title?: string; dueDate?: string | null; userId?: string | null },
    organizationId?: string | null,
    byUserId?: string | null,
  ) {
    const lead = await this.prisma.lead.findFirst({
      where: { id: leadId, source: LeadSource.SURPLUS, ...(organizationId ? { organizationId } : {}) },
      select: { id: true },
    });
    if (!lead) throw new BadRequestException('Surplus lead not found');
    const title = String(body.title || '').trim();
    if (!title) throw new BadRequestException('Say what the next action is.');
    const due = body.dueDate ? new Date(body.dueDate) : null;
    if (!due || isNaN(due.getTime())) throw new BadRequestException('Give the next action a due date.');
    const userId = body.userId || byUserId || null;
    if (userId) {
      const user = await this.prisma.user.findFirst({
        where: { id: userId, ...(organizationId ? { organizationId } : {}) },
        select: { id: true },
      });
      if (!user) throw new BadRequestException('That person is not on the team.');
    }
    if (body.taskId) {
      const task = await this.prisma.task.findFirst({ where: { id: body.taskId, leadId, completed: false }, select: { id: true } });
      if (!task) throw new BadRequestException('That follow-up is no longer open.');
      return this.prisma.task.update({ where: { id: task.id }, data: { title, dueDate: due, userId } });
    }
    const task = await this.prisma.task.create({ data: { leadId, title, dueDate: due, userId } });
    await this.prisma.activity.create({
      data: { leadId, userId: byUserId || null, type: 'TASK_CREATED', description: `Next action set: ${title}`, metadata: { title } },
    });
    return task;
  }

  /**
   * Mark an envelope as having come back undeliverable, or undo that. The
   * address on it is not written to again (see letterState), and the
   * returned letter stops holding the claim in Letter sent.
   */
  async markLetterReturned(
    letterId: string,
    returned: boolean,
    organizationId?: string | null,
    userId?: string | null,
  ) {
    const letter = await this.prisma.surplusLetter.findFirst({
      where: { id: letterId, ...(organizationId ? { organizationId } : {}) },
      include: { surplusDetail: { select: { leadId: true } } },
    });
    if (!letter) throw new BadRequestException('Letter not found');
    const returnedAt = returned ? new Date() : null;
    await this.prisma.surplusLetter.update({ where: { id: letter.id }, data: { returnedAt } });
    if (returned) {
      // Nobody is going to reply to an envelope that came back. The follow-up
      // the mailing opened is done; the next letter, to a better address, is
      // the next action.
      await this.prisma.task.updateMany({
        where: {
          leadId: letter.surplusDetail.leadId,
          completed: false,
          title: letter.recipientName
            ? `${LETTER_REPLY_TASK_PREFIX}${letter.recipientName}`
            : { startsWith: LETTER_REPLY_TASK_PREFIX },
        },
        data: { completed: true, completedAt: new Date() },
      });
    }
    if (returned && userId) {
      await this.prisma.note.create({
        data: {
          leadId: letter.surplusDetail.leadId,
          userId,
          content:
            `Letter mailed ${letter.mailedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York' })}` +
            (letter.recipientName ? ` to ${letter.recipientName}` : '') +
            (letter.address ? ` at ${letter.address}` : '') +
            ' came back undeliverable. That address is not to be mailed again.',
        },
      });
    }
    return { id: letter.id, returnedAt };
  }

  /** Take one envelope out of the history and re-cache the latest. */
  async removeLetter(letterId: string, organizationId?: string | null) {
    const letter = await this.prisma.surplusLetter.findFirst({
      where: { id: letterId, ...(organizationId ? { organizationId } : {}) },
    });
    if (!letter) throw new BadRequestException('Letter not found');
    await this.prisma.surplusLetter.delete({ where: { id: letter.id } });
    const latest = await this.prisma.surplusLetter.findFirst({
      where: { surplusDetailId: letter.surplusDetailId },
      orderBy: { mailedAt: 'desc' },
    });
    await this.prisma.surplusDetail.update({
      where: { id: letter.surplusDetailId },
      data: { letterMailedAt: latest?.mailedAt || null, letterMailedTo: latest?.address || null },
    });
    return { removed: 1 };
  }

  async bulkStage(
    ids: string[],
    stage: string,
    organizationId?: string | null,
    userId?: string | null,
    dead?: { reason?: string | null; note?: string | null; override?: boolean | null },
  ) {
    const target = stageFromText(stage);
    if (target === SurplusStage.DEAD && !deadReasonOf(dead?.reason)) {
      throw new BadRequestException('Marking claims Dead needs a reason.');
    }
    const where: any = { id: { in: ids }, source: LeadSource.SURPLUS };
    if (organizationId) where.organizationId = organizationId;
    const leads = await this.prisma.lead.findMany({ where, include: LEAD_INCLUDE });
    if (!leads.length) return { updated: 0, stage: target };

    // The same gate as update(). Refused as a whole rather than moving the
    // claimants that pass: a kanban drag restages one property, and half a
    // property at Agreement Signed reads as if the agreement covered everyone.
    const refused = (
      await Promise.all(
        leads.map(async (l) => ({
          name: `${l.sellerFirstName || ''} ${l.sellerLastName || ''}`.trim() || 'a claimant',
          why: l.surplusDetail
            ? stageGateError(l.surplusDetail, target, await this.gateContext(l, l.surplusDetail)) ||
              (target === SurplusStage.DEAD
                ? deadGateError(dead?.reason, this.deadEffort(l, l.surplusDetail), { on: !!dead?.override, note: dead?.note })
                : null)
            : null,
        })),
      )
    )
      .filter((r) => r.why);
    if (refused.length) {
      const first = refused[0];
      const more = refused.length > 1 ? ` (and ${refused.length - 1} more)` : '';
      throw new BadRequestException(`${first.name}${more}: ${first.why}`);
    }

    const leadIds = leads.map((l) => l.id);
    const res = await this.prisma.surplusDetail.updateMany({
      where: { leadId: { in: leadIds } },
      data: { stage: target },
    });
    // Dead is the one stage the Lead row mirrors, so the lead list and the
    // digest stop offering the claimant. update() does the same for one card.
    if (target === SurplusStage.DEAD) {
      await this.prisma.lead.updateMany({ where: { id: { in: leadIds } }, data: { status: 'DEAD' } });
      await this.prisma.surplusDetail.updateMany({
        where: { leadId: { in: leadIds } },
        data: { deadReason: dead!.reason, deadNote: (dead?.note || '').trim() || null, deadAt: new Date() },
      });
    } else {
      // Anything moved out of Dead is revived: the reason goes with it.
      await this.prisma.surplusDetail.updateMany({
        where: { leadId: { in: leadIds }, deadReason: { not: null } },
        data: { deadReason: null, deadNote: null, deadAt: null },
      });
    }
    for (const id of leadIds) await this.scheduleStageTask(id, target, userId);
    return { updated: res.count, stage: target };
  }

  /**
   * When surplus calls actually connect, by weekday and hour, over the last
   * ninety days. Read straight off the call log: every browser call on a
   * surplus lead is an attempt, and an outcome where a person picked up is a
   * connection. The course asks for this so the team's real best calling
   * windows surface from evidence rather than folklore.
   *
   * Hours are America/New_York, because that is where the claimants are.
   */
  async callStats(organizationId?: string | null) {
    const since = new Date(Date.now() - 90 * 86_400_000);
    const calls = await this.prisma.callLog.findMany({
      where: {
        type: 'twilio_browser',
        createdAt: { gte: since },
        lead: {
          source: LeadSource.SURPLUS,
          ...(organizationId ? { organizationId } : {}),
        },
      },
      select: { createdAt: true, outcome: true, disposition: true },
    });

    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      hour: 'numeric',
      hour12: false,
    });
    const byWeekday = DAYS.map((day) => ({ day, calls: 0, connected: 0 }));
    const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0, connected: 0 }));
    /** Weekday by two-hour block, for naming a best window. */
    const blocks = new Map<string, { day: string; fromHour: number; calls: number; connected: number }>();

    let connectedTotal = 0;
    for (const c of calls) {
      const parts = fmt.formatToParts(c.createdAt);
      const day = parts.find((p) => p.type === 'weekday')?.value || 'Sun';
      const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
      // Calls logged before the outcome enum existed carry only the
      // wholesaling disposition; the three that imply a conversation count.
      const connected =
        surplusCallConnected(c.outcome) ||
        (!c.outcome && ['Follow Up', 'Requested Appointment', 'Not Interested'].includes(c.disposition || ''));
      const di = Math.max(0, DAYS.indexOf(day));
      byWeekday[di].calls += 1;
      byHour[hour].calls += 1;
      const fromHour = hour - (hour % 2);
      const key = `${day}:${fromHour}`;
      const b = blocks.get(key) || { day, fromHour, calls: 0, connected: 0 };
      b.calls += 1;
      if (connected) {
        connectedTotal += 1;
        byWeekday[di].connected += 1;
        byHour[hour].connected += 1;
        b.connected += 1;
      }
      blocks.set(key, b);
    }

    // A best window needs enough calls behind it to mean anything.
    const MIN_BLOCK = 5;
    const best = Array.from(blocks.values())
      .filter((b) => b.calls >= MIN_BLOCK && b.connected > 0)
      .sort((a, b) => b.connected / b.calls - a.connected / a.calls || b.calls - a.calls)[0] || null;
    const clock = (h: number) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;

    return {
      sinceDays: 90,
      calls: calls.length,
      connected: connectedTotal,
      connectRate: calls.length ? connectedTotal / calls.length : 0,
      byWeekday,
      byHour,
      best: best
        ? {
            label: `${best.day} ${clock(best.fromHour)} to ${clock(best.fromHour + 2)}`,
            /** Eastern weekday ('Tue') and first hour of the two-hour block, so a page can say "that is now". */
            day: best.day,
            fromHour: best.fromHour,
            calls: best.calls,
            connected: best.connected,
            rate: best.connected / best.calls,
          }
        : null,
    };
  }

  /**
   * Remove leads outright, and record a tombstone so the county poll cannot
   * bring them back.
   *
   * The tombstone is written FIRST and deliberately. Deleting the lead cascades
   * SurplusDetail away, taking the dedupeUid the poll matches on with it, so
   * after the delete there is nothing left to write one from. Without it the
   * case reads as brand new the next morning and returns with every note,
   * edited number and Dead marking gone, which is exactly what was happening.
   *
   * Marking a lead Dead is the normal way to retire one. This exists for a case
   * that should never have been ingested at all.
   */
  async bulkDelete(ids: string[], organizationId?: string) {
    const doomed = await this.prisma.lead.findMany({
      where: {
        id: { in: ids },
        source: LeadSource.SURPLUS,
        ...(organizationId ? { organizationId } : {}),
      },
      select: {
        id: true,
        propertyAddress: true,
        organizationId: true,
        surplusDetail: {
          select: { dedupeUid: true, county: true, caseNumber: true },
        },
        sellerFirstName: true,
        sellerLastName: true,
      },
    });
    if (!doomed.length) return { deleted: 0 };

    const tombstones = doomed
      .filter((l) => l.surplusDetail?.dedupeUid)
      .map((l) => ({
        organizationId: l.organizationId,
        dedupeUid: l.surplusDetail!.dedupeUid,
        county: l.surplusDetail!.county,
        caseNumber: l.surplusDetail!.caseNumber,
        claimant: `${l.sellerFirstName || ''} ${l.sellerLastName || ''}`.trim() || null,
        propertyAddress: l.propertyAddress,
        reason: 'deleted',
      }));

    if (tombstones.length) {
      await this.prisma.surplusSuppression.createMany({ data: tombstones });
    }

    const res = await this.prisma.lead.deleteMany({
      where: { id: { in: doomed.map((l) => l.id) } },
    });
    this.logger.log(
      `Deleted ${res.count} surplus lead(s), ${tombstones.length} suppressed from re-ingestion`,
    );
    return { deleted: res.count };
  }

  // ─── Reading ──────────────────────────────────────────────────────────────

  async get(id: string, organizationId?: string) {
    const lead = await this.prisma.lead.findFirst({
      where: {
        id,
        source: LeadSource.SURPLUS,
        ...(organizationId ? { organizationId } : {}),
      },
      // Heirs travel with the detail: an Estate claimant's queue, card and
      // panel all depend on whether a living heir is on file.
      include: LEAD_INCLUDE,
    });
    if (!lead || !lead.surplusDetail) return null;
    return this.toRow(lead, await this.rowContext(organizationId));
  }

  async list(filters: SurplusListFilters) {
    const page = Math.max(1, filters.page || 1);
    // The Letters view holds every case on one page, so nobody pages through
    // the board to find them. It is a two-month slice of A and B Tier, well
    // under this cap.
    const pageSize = Math.min(filters.letters ? 1000 : 200, filters.pageSize || 60);

    const asList = (v?: string) =>
      String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

    const detailWhere: any = {};

    const tiers = asList(filters.tier);
    if (tiers.length) detailWhere.tier = { in: tiers };

    // The review rating is stored, not computed, so it narrows in SQL.
    const ratings = filters.letters ? LETTERS_RATINGS : asList(filters.rating).map((r) => r.toUpperCase());
    if (ratings.length) {
      const named = ratings.filter((r) => r !== 'NONE');
      detailWhere.AND = [
        ...(detailWhere.AND || []),
        {
          OR: [
            ...(named.length ? [{ reviewRating: { in: named } }] : []),
            ...(ratings.includes('NONE') ? [{ reviewRating: null }] : []),
          ],
        },
      ];
    }

    const stages = asList(filters.stage);
    if (stages.length) detailWhere.stage = { in: stages };
    else if (filters.hideDead) detailWhere.stage = { not: SurplusStage.DEAD };

    if (filters.batchId) {
      detailWhere.batchMembers = { some: { batchId: filters.batchId } };
    }

    if (filters.claimantType) {
      detailWhere.claimantType = claimantTypeFromText(filters.claimantType);
    } else if (!filters.batchId) {
      // Lienholders are a different conversation with different economics and
      // are out of the default view rather than mixed in with owners and heirs.
      detailWhere.claimantType = { not: SurplusClaimantType.LIENHOLDER };
    }

    // The floor is enforced at ingestion, but a lead whose surplus was later
    // revised down should drop out of the feed too.
    // The weekly prune asks for the ones that fell below the floor on purpose.
    if (!filters.batchId && !filters.includeBelowFloor) detailWhere.grossSurplus = { gte: SURPLUS_FLOOR };
    if (filters.band === '15-25') detailWhere.grossSurplus = { gte: 15000, lt: 25000 };
    if (filters.band === '25-50') detailWhere.grossSurplus = { gte: 25000, lt: 50000 };
    if (filters.band === '50+') detailWhere.grossSurplus = { gte: 50000 };

    // Default is every county we hold data for, which is what "no filter"
    // should mean. The old default filtered to a hardcoded "active" list, so a
    // county we started ingesting was invisible until somebody edited a
    // constant and redeployed.
    const county = filters.county || 'all';
    if (county !== 'all') detailWhere.county = county;

    if (filters.hideDnc) detailWhere.doNotCall = false;

    const now = new Date();
    const back = (days: number) => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      d.setDate(d.getDate() - days);
      return d;
    };

    // Too early to work. Nobody can be approached until the 120 day claim
    // window is nearly up, so the board opens on the claims that are ready and
    // these are one toggle away. The notice is the clock; the sale stands in
    // where no notice has been read, the same fallback the trace gate uses, and
    // a claim with neither date stays visible because unknown is not early.
    // The Letters view: day 50 to day 330 after the SALE, whatever the early
    // toggle and the age menu say. A window a day wider each side in SQL;
    // the exact days are checked on the row, by the same day math the board
    // shows.
    if (filters.letters) {
      detailWhere.saleDate = { gte: back(LETTERS_TO_DAY + 1), lte: back(LETTERS_FROM_DAY - 1) };
    }

    if (filters.hideEarly && !filters.letters) {
      const opensAt = back(SURPLUS_EARLY_DAYS);
      detailWhere.AND = [
        ...(detailWhere.AND || []),
        {
          OR: [
            { noticeDate: { lte: opensAt } },
            { noticeDate: null, saleDate: { lte: opensAt } },
            { noticeDate: null, saleDate: null },
          ],
        },
      ];
    }

    // The age of a claim, in the three bands the work actually splits into:
    // still inside the 120 day claim window, open and workable, and past a
    // year where only an attorney can ask for the money. The notice is the
    // clock and the sale stands in where no notice has been read, the same
    // fallback the early filter and the trace gate use. A claim with neither
    // date has no age and is in none of the bands.
    if (filters.noticeAge && !filters.letters) {
      const aged = (range: { gte?: Date; lte?: Date; lt?: Date; gt?: Date }) => {
        detailWhere.AND = [
          ...(detailWhere.AND || []),
          { OR: [{ noticeDate: range }, { noticeDate: null, saleDate: range }] },
        ];
      };
      // The board's "New, 7 days" chip. Not offered in the age menu itself.
      if (filters.noticeAge === '0-7') aged({ gte: back(7) });
      if (filters.noticeAge === 'under-120') aged({ gt: back(120) });
      if (filters.noticeAge === '120-365') aged({ gte: back(365), lte: back(120) });
      if (filters.noticeAge === '365+') aged({ lt: back(365) });
    }

    const where: any = {
      source: LeadSource.SURPLUS,
      ...(filters.organizationId ? { organizationId: filters.organizationId } : {}),
      surplusDetail: { is: detailWhere },
    };

    // "Mine": the cases this teammate owns. Unowned cases are everyone's and
    // stay out of it.
    if (filters.ownerId) where.assignedToUserId = filters.ownerId;

    // Word by word, so a first name followed by a last or middle name finds
    // the person. See surplusSearchWhere.
    const searched = surplusSearchWhere(filters.search);
    if (searched) where.AND = [searched];

    let rows: any[];
    let people: Map<string, any[]>;
    if (filters.useRowCache) {
      const built = await this.boardRowsFor(where, this.orderFor(filters.sort), filters.organizationId, 5000);
      rows = built.map((b) => b.row);
      people = new Map(built.map((b) => [b.row.id, b.heirs]));
    } else {
      const leads = await this.prisma.lead.findMany({
        where,
        // Heirs travel with the detail: an Estate claimant's queue, card and
        // panel all depend on whether a living heir is on file.
        include: LEAD_INCLUDE,
        orderBy: this.orderFor(filters.sort),
        take: 5000,
      });
      const ctx = await this.rowContext(filters.organizationId);
      rows = leads.filter((l) => l.surplusDetail).map((l) => this.toRow(l, ctx));
      people = new Map(leads.map((l) => [l.id, (l.surplusDetail as any)?.heirs || []]));
    }

    // A claim found through somebody around it says who, or the board shows
    // the claimant's name for a search that typed the daughter's. A copy, not
    // a write: cached rows are shared between requests.
    if (filters.search) {
      rows = rows.map((r) => ({ ...r, searchMatches: surplusSearchPeopleHits(filters.search!, people.get(r.id) || []) }));
    }

    // These read the compliance gate, a derived clock, or the per-number DNC
    // flags, none of which is a single column, so they are the passes done in
    // memory.
    // A skip trace flags DNC per number, so a lead is uncallable when every
    // number it has is on a registry. The detail-level doNotCall flag only
    // catches leads somebody marked by hand, which is why hiding DNC appeared
    // to do nothing on imported rows. A lead with no numbers at all is not
    // do-not-call, it is un-traced, and hiding it would bury the mismatches
    // that need a manual re-trace.
    if (filters.hideDnc) {
      rows = rows.filter((r) => !(r.phones.length > 0 && r.cleanPhoneCount === 0));
    }
    // Retired cases are hidden by default. A distributed or already-assigned
    // case is not a lead, and the board is a call list before it is an archive.
    if (filters.claimStatus) {
      const wanted = asList(filters.claimStatus);
      rows = rows.filter((r) => wanted.includes(r.claimStatus));
    } else if (filters.hideRetired !== false && !filters.batchId) {
      rows = rows.filter((r) => r.workScore > 0 || r.stage === SurplusStage.DEAD);
    }

    // The queue is computed, so it filters here rather than in SQL. Cheap: the
    // list already materializes every matching row before paginating.
    const queues = filters.letters ? [] : asList(filters.queue);
    if (queues.length) rows = rows.filter((r) => queues.includes(r.queue));

    if (filters.lienWindow === 'open') rows = rows.filter((r) => r.lienWindowOpen);
    if (filters.lienWindow === 'closed') rows = rows.filter((r) => !r.lienWindowOpen);
    if (filters.blockedOnly) rows = rows.filter((r) => !r.compliance.clear);

    // The course's two working lists: people we have never heard from, and
    // files with a channel nobody has tried yet.
    if (filters.contact) rows = rows.filter((r) => r.contactStatus === filters.contact);
    if (filters.missingChannel) rows = rows.filter((r) => r.channelsMissing.length > 0);
    if (filters.letterDue) rows = rows.filter((r) => r.letterDue);

    if (filters.letters) {
      rows = rows.filter((r) => inLettersWindow(r.daysSinceSale));
      // Per claimant: a co-owner already written to drops out, the one still
      // waiting for a letter stays.
      if (filters.lettersNotSent) rows = rows.filter((r) => !r.letterMailedAt);
      if (filters.lettersPastCallDay) rows = rows.filter((r) => (r.daysSinceSale ?? 0) >= LETTERS_CALL_DAY);
    }
    if (filters.updateOverdue) rows = rows.filter((r) => r.claimantUpdate?.overdue);

    if (filters.sort === 'untapped') {
      rows.sort(
        (a, b) =>
          (CONTACT_RANK[a.contactStatus] || 0) - (CONTACT_RANK[b.contactStatus] || 0) ||
          b.workScore - a.workScore,
      );
    }

    if (filters.sort === 'notice') {
      rows.sort((a, b) => (a.noticeAge ?? 9999) - (b.noticeAge ?? 9999));
    }
    if (filters.sort === 'net') rows.sort((a, b) => b.netToClaimant - a.netToClaimant);
    if (filters.sort === 'surplus') rows.sort((a, b) => b.grossSurplus - a.grossSurplus);
    // The default the board opens on: who to call first. The course order,
    // queue first: a short window, then the biggest surplus, then the nearest
    // cutoff. The work score used to lead here, and it let an entity with
    // eight touches and an overdue task sit above a claimant 27 days from
    // the cutoff.
    if (filters.letters) {
      // Oldest sale first: the top of the list is the next to cross day 100
      // and move into A/B calling. A column click still re-sorts the page.
      rows.sort((a, b) => (b.daysSinceSale ?? -1) - (a.daysSinceSale ?? -1));
    } else if (!filters.sort || filters.sort === 'work') rows.sort(callOrder);
    if (filters.sort === 'tier') {
      const order = [SurplusTier.A, SurplusTier.B, SurplusTier.C, SurplusTier.UNBANDED];
      rows.sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier));
    }

    // ── Group by subject property ────────────────────────────────────────────
    // One sale owes several people, and each is its own lead with its own claim
    // and its own conversation. On the board that read as duplicate cards for
    // one house: Myrtis Griffin and Jessie Hall are both owed on 0 Hardee St,
    // and a reviewer sees the same address twice and cannot tell why.
    //
    // Grouping happens HERE and not in the browser because the board pages. Two
    // claimants on one property can land either side of a page boundary, and a
    // client-side group would then split them and show the duplicate anyway.
    const underYear = (days: number | null | undefined) => days == null || days <= 365;
    if (filters.group !== 'lead') {
      const groups = groupByProperty(rows).filter(
        (g: any) =>
          (!filters.estate || g.anyDeceased) &&
          (!filters.competingLien || (g.claimants || []).some((c: any) => c.competingLien)) &&
          (!filters.shortWindow || g.shortWindow) &&
          (!filters.underYear || underYear(g.daysSinceSale)),
      );
      const total = groups.length;
      const start = (page - 1) * pageSize;
      return {
        data: sortByBoardColumn(groups, filters.sortColumn, filters.sortDir).slice(start, start + pageSize),
        grouped: true,
        total,
        // Claimants on the properties that passed, so the count matches the board.
        leadCount: groups.reduce((n: number, g: any) => n + (g.claimants || []).length, 0),
        page,
        pageSize,
        counties: await this.countiesInUse(filters.organizationId),
        surplusFloor: SURPLUS_FLOOR,
        disclosureLabels: DISCLOSURE_LABELS,
      };
    }

    rows = rows.filter(
      (r: any) =>
        (!filters.estate || r.isDeceased) &&
        (!filters.competingLien || r.competingLien) &&
        (!filters.shortWindow || r.shortWindow) &&
        (!filters.underYear || underYear(r.daysSinceSale)),
    );
    const total = rows.length;
    const start = (page - 1) * pageSize;

    return {
      data: rows.slice(start, start + pageSize),
      grouped: false,
      leadCount: rows.length,
      total,
      page,
      pageSize,
      counties: await this.countiesInUse(filters.organizationId),
      surplusFloor: SURPLUS_FLOOR,
      disclosureLabels: DISCLOSURE_LABELS,
    };
  }

  /**
   * The counties actually represented in the data, for the filter.
   *
   * Was a hardcoded list of four "active" and four "candidate" Florida
   * counties, which offered Lee, Marion, Volusia and four more that hold no
   * leads: a filter whose every option but one returns an empty board. The
   * list of counties we INTEND to work is a roadmap, not a filter, and it does
   * not belong in a dropdown that is there to narrow what is on screen.
   */
  /**
   * The board's rows for this query, in its order, reusing rows built by
   * earlier requests where their stamp still matches. See SurplusRowCache.
   *
   * The stamp is read before the full load, so a write landing in between
   * leaves a row NEWER than its stamp, and the next request rebuilds it. The
   * safe direction: a cached row is never older than the stamp it is filed
   * under.
   */
  private async boardRowsFor(
    where: any,
    orderBy: any,
    organizationId?: string | null,
    take?: number,
  ): Promise<{ row: any; heirs: any[] }[]> {
    const key = organizationId || '*';
    const run = async () => {
      let cache = this.boardRows.get(key);
      if (!cache) {
        cache = new SurplusRowCache(BOARD_ROW_TTL_MS);
        this.boardRows.set(key, cache);
      }
      cache.prune();

      const stamps = await this.prisma.lead.findMany({
        where,
        select: ROW_STAMP_SELECT,
        ...(orderBy ? { orderBy } : {}),
        ...(take ? { take } : {}),
      });
      const stampOf = new Map(stamps.map((s) => [s.id, rowStamp(s)]));
      const stale = stamps.filter((s) => !cache!.get(s.id, stampOf.get(s.id)!)).map((s) => s.id);

      if (stale.length) {
        const ctx = await this.rowContext(organizationId);
        // In chunks, so a large org stays well under Postgres's bind limit.
        for (let i = 0; i < stale.length; i += 2000) {
          const leads = await this.prisma.lead.findMany({
            where: { id: { in: stale.slice(i, i + 2000) } },
            include: LEAD_INCLUDE,
          });
          for (const l of leads) {
            if (!l.surplusDetail) continue;
            cache.set(l.id, stampOf.get(l.id)!, {
              row: this.toRow(l, ctx),
              heirs: (l.surplusDetail as any).heirs || [],
            });
          }
        }
      }

      // A lead deleted between the stamp and the load has no row under its
      // stamp and drops out, as it would have from a fresh query.
      return stamps
        .map((s) => cache!.peek(s.id, stampOf.get(s.id)!))
        .filter((b): b is { row: any; heirs: any[] } => !!b);
    };

    const prev = this.boardLocks.get(key) || Promise.resolve();
    const mine = prev.catch(() => undefined).then(run);
    this.boardLocks.set(key, mine);
    try {
      return await mine;
    } finally {
      if (this.boardLocks.get(key) === mine) this.boardLocks.delete(key);
      this.scheduleBoardRelease(key);
    }
  }

  /**
   * Let go of an org's rows once nobody has loaded the board for a window.
   * The rows run about 30 KB each, so 3,000 of them are about 90 MB, and
   * without this they would stay until the next board load however long that
   * took. Unref'd, so it never holds the process open.
   */
  private readonly boardReleaseTimers = new Map<string, NodeJS.Timeout>();
  private scheduleBoardRelease(key: string) {
    clearTimeout(this.boardReleaseTimers.get(key));
    const timer = setTimeout(() => {
      this.boardReleaseTimers.delete(key);
      const cache = this.boardRows.get(key);
      if (!cache) return;
      cache.prune();
      if (cache.size === 0) this.boardRows.delete(key);
    }, BOARD_ROW_TTL_MS + 1_000);
    timer.unref?.();
    this.boardReleaseTimers.set(key, timer);
  }

  private async countiesInUse(organizationId?: string | null): Promise<string[]> {
    const rows = await this.prisma.surplusDetail.findMany({
      where: {
        ...(organizationId ? { organizationId } : {}),
        county: { not: null },
      },
      distinct: ['county'],
      select: { county: true },
      orderBy: { county: 'asc' },
    });
    return rows.map((r) => r.county!).filter(Boolean);
  }

  private orderFor(sort?: string): any {
    // The id breaks ties. Without it, claims sharing a notice date (or a null
    // one) came back in whatever order Postgres chose that time, the board's
    // stable sorts kept that order, and a claim could hop between pages from
    // one reload to the next.
    const byId = { id: 'asc' as const };
    switch (sort) {
      case 'surplus':
        return [{ surplusDetail: { grossSurplus: { sort: 'desc', nulls: 'last' } } }, byId];
      case 'tier':
        return [{ surplusDetail: { tier: 'asc' } }, byId];
      default:
        // Newest notice first: the clock starts at the notice, so the freshest
        // one has the most runway left to work.
        return [{ surplusDetail: { noticeDate: { sort: 'desc', nulls: 'last' } } }, byId];
    }
  }

  /**
   * Board headline numbers. `belowFloor` counts leads that were ingested above
   * the floor and have since been revised under it, which is why the number can
   * be non-zero at all.
   */
  async stats(organizationId?: string) {
    return this.statsCache.get(organizationId || '*', () => this.computeStats(organizationId));
  }

  private async computeStats(organizationId?: string) {
    // Only the board asks for these, so they share its row cache.
    const built = await this.boardRowsFor(
      {
        source: LeadSource.SURPLUS,
        ...(organizationId ? { organizationId } : {}),
        surplusDetail: { isNot: null },
      },
      // A fixed order, so co-owners tied on work score pick the same head
      // claimant (and so the same queue and rating) on every load.
      [{ id: 'asc' }],
      organizationId,
    );
    const all = built.map((b) => b.row);
    const feed = all.filter(
      (r) => r.grossSurplus >= SURPLUS_FLOOR && r.claimantType !== SurplusClaimantType.LIENHOLDER,
    );

    // Counted the way the board counts, on three axes that were all wrong.
    //
    // PROPERTIES, not claimants. A sale that owes two co-owners is one case
    // with one pot of money, and counting it twice made the headline disagree
    // with the row count directly under it: 74 against 47.
    //
    // LIVE ONLY. Dead is hidden on the board by default, so counting retired
    // leads in the headline describes a board nobody is looking at.
    //
    // And the money is summed PER PROPERTY. netToClaimant is the whole surplus
    // as it stands for that claimant, so adding it up across co-owners counted
    // the same pot once per person: on the live board that inflated the
    // pipeline by $594,723 across fourteen co-owned properties.
    const live = feed.filter((r) => r.stage !== SurplusStage.DEAD);
    const props = groupByProperty(live);

    return {
      openClaims: props.length,
      claimantCount: live.length,
      newSevenDays: props.filter((p: any) => p.noticeAge !== null && p.noticeAge <= 7).length,
      tierA: props.filter((p: any) => p.tier === SurplusTier.A).length,
      /**
       * The Letters tab and its two chips, counted as the list counts them:
       * A or B Tier, day 50 to 330 after the sale, retired cases out.
       */
      letters: (() => {
        const inView = props.filter(
          (p: any) =>
            LETTERS_RATINGS.includes(p.reviewRating) && inLettersWindow(p.daysSinceSale) && p.workScore > 0,
        );
        return {
          total: inView.length,
          notSent: inView.filter((p: any) => (p.claimants || []).some((c: any) => !c.letterMailedAt)).length,
          pastCallDay: inView.filter((p: any) => (p.daysSinceSale ?? 0) >= LETTERS_CALL_DAY).length,
        };
      })(),
      /**
       * Properties per review rating, for the A Tier and B Tier buttons, and
       * how many of each the board hides as too early. Same counting as the
       * queues beside them.
       */
      ratings: {
        A: props.filter((p: any) => p.reviewRating === 'A').length,
        B: props.filter((p: any) => p.reviewRating === 'B').length,
      },
      ratingsEarly: {
        A: props.filter((p: any) => p.reviewRating === 'A' && isTooEarly(p)).length,
        B: props.filter((p: any) => p.reviewRating === 'B' && isTooEarly(p)).length,
      },
      // Counts per work queue, so the quick filters can show what they hold
      // without the board guessing. Property counts, because clicking a chip
      // filters properties.
      queues: Object.values(SurplusQueue).reduce((acc: Record<string, number>, q) => {
        acc[q] = props.filter((p: any) => p.queue === q).length;
        return acc;
      }, {}),
      /**
       * How many of each queue's properties the board hides as too early.
       * The chip said 140 while the list said 101, and the 39 between them
       * were never explained on screen. Same rule as the list's hideEarly.
       */
      queuesEarly: Object.values(SurplusQueue).reduce((acc: Record<string, number>, q) => {
        acc[q] = props.filter((p: any) => p.queue === q && isTooEarly(p)).length;
        return acc;
      }, {}),
      /** One pot per sale. See the note above. */
      netInPipeline: props.reduce((acc: number, p: any) => acc + (p.netToClaimant || 0), 0),
      // The two working lists, as property counts to match the chips.
      notTapped: props.filter((p: any) => p.contactStatus === 'not_tapped' && p.workScore > 0).length,
      missingChannel: props.filter((p: any) => p.channelsMissing?.length > 0 && p.workScore > 0).length,
      letterDue: props.filter((p: any) => p.letterDue).length,
      updateOverdue: props.filter((p: any) => p.claimantUpdateOverdue).length,
      // Real money, off the check: what the county has paid in, and what
      // the company kept on claims that have paid out.
      collected: all
        .filter((r) => [SurplusStage.CHECK_RECEIVED, SurplusStage.PAID].includes(r.stage as SurplusStage))
        .reduce((s, r) => s + (r.disbursement?.checkAmount || 0), 0),
      feesEarned: all
        .filter((r) => r.stage === SurplusStage.PAID)
        .reduce((s, r) => s + (r.disbursement?.companyShare || 0), 0),
      recoveries: all.filter((r) => r.stage === SurplusStage.PAID).length,
      complianceBlocked: all.filter((r) => !r.compliance.clear).length,
      belowFloor: all.length - all.filter((r) => r.grossSurplus >= SURPLUS_FLOOR).length,
      total: all.length,
    };
  }

  // ─── Shaping ──────────────────────────────────────────────────────────────

  /** The per-request lookups every row reads, fetched once. */
  private async rowContext(organizationId?: string | null): Promise<RowContext> {
    const counties = await this.counties.mapFor(organizationId);
    const templateVersions = await this.templates.activeVersionsByCounty(
      organizationId,
      Array.from(counties.values()).map((c) => c.name),
    );
    return { counties, templateVersions };
  }

  private toRow(lead: any, ctx: RowContext = {}) {
    const d = lead.surplusDetail;
    const county = d.county ? ctx.counties?.get(String(d.county).toLowerCase()) || null : null;

    // Numbers somebody marked wrong or disconnected, on the claimant or on a
    // person on the case. Shown flagged, never counted as callable, so a dead
    // number cannot keep a claim in Call now.
    const badNumbers = new Set(badPhonesOf(lead.badContacts).map(phoneTail).filter(Boolean));
    const phones = [
      { number: normalizePhoneDigits(lead.sellerPhone) || '', type: d.phone1Type, dnc: d.phone1Dnc },
      { number: normalizePhoneDigits(d.phone2) || '', type: d.phone2Type, dnc: d.phone2Dnc },
      { number: normalizePhoneDigits(d.phone3) || '', type: d.phone3Type, dnc: d.phone3Dnc },
      { number: normalizePhoneDigits(d.phone4) || '', type: d.phone4Type, dnc: d.phone4Dnc },
    ]
      .filter((p) => p.number)
      .map((p) => ({ ...p, bad: badNumbers.has(phoneTail(p.number)) }));
    const emails = [lead.sellerEmail, d.email2].map((e) => cellText(e)).filter(Boolean);

    // Heirs come off the detail row. Shaped by the same function the heirs
    // endpoint uses, so the board and the panel cannot disagree about who is
    // callable. The counts consider only the LIVING: a dead heir cannot sign
    // either, and their share needs its own estate opened.
    const heirRows = (d.heirs || []).map((h: any) => heirRow(h, badNumbers));
    // Signer counts read heirs only. A neighbor with a phone number is a
    // route to the claimant, not somebody who can file.
    const livingHeirs = heirRows.filter((h: any) => !h.deceased && h.isHeir);
    const callableHeirs = livingHeirs.filter((h: any) => h.callable);
    // The clerk's row is county correspondence, not a route to the claimant.
    const associates = heirRows.filter((h: any) => !h.deceased && !h.isHeir && !isCountyContactRole(h.role));

    const week = isoWeekKey();
    const staleWeek = d.touchWeek && d.touchWeek !== week;
    const touchDays = staleWeek ? {} : (d.touchDays as Record<string, boolean>) || {};
    const totalTouches = (d.touchCount || 0) + touchDayCount(d.touchDays);

    const facts = {
      surplusType: d.surplusType,
      fundLocation: d.fundLocation,
      claimantType: d.claimantType,
      deceased: d.deceased,
      heirsRequired: d.heirsRequired,
      competingLien: d.competingLien,
      grossSurplus: d.grossSurplus,
      liens: (d.liens as SurplusLien[]) || [],
      noticeDate: d.noticeDate,
      noticeConfirmed: d.noticeConfirmed,
      certOfDisbursements: d.certOfDisbursements,
      totalConsideration: d.totalConsideration,
      licensedRepId: d.licensedRepId,
      disclosures: (d.disclosures as Record<string, boolean>) || {},
      entitlementVerified: d.entitlementVerified,
      titleSearchComplete: d.titleSearchComplete,
      stage: d.stage,
    };

    const gate = complianceGate(facts);

    // What Unresponsive would still need. Empty means every channel has been tried.
    const effortMissing = deadGateMissing(SurplusDeadReason.UNRESPONSIVE, this.deadEffort(lead, d));
    const row = {
      id: lead.id,
      claimant: `${lead.sellerFirstName} ${lead.sellerLastName}`.trim(),
      /** The two halves, so the card can correct a name printed in the wrong order. */
      firstName: lead.sellerFirstName || '',
      lastName: lead.sellerLastName || '',
      isEntity: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`),
      /** The teammate who owns this claimant's case, or null. */
      ownerId: lead.assignedToUserId || null,
      ownerName: lead.assignedTo ? `${lead.assignedTo.firstName || ''} ${lead.assignedTo.lastName || ''}`.trim() : null,
      claimantType: d.claimantType,
      address: lead.propertyAddress,
      city: lead.propertyCity,
      state: lead.propertyState,
      zip: lead.propertyZip,
      county: d.county,
      caseNumber: d.caseNumber,
      parcelId: d.parcelId,
      /** Where to find this county's probate filings by hand, when known. */
      courtRecordsUrl: county?.courtRecordsUrl || courtRecordsUrl(d.county),
      /**
       * What this county requires to file, off the county table. Null when
       * the county is not on the list yet, which the panel says out loud
       * rather than showing an empty section.
       */
      countyInfo: county
        ? {
            id: county.id,
            claimFormUrl: county.claimFormUrl,
            surplusListUrl: county.surplusListUrl,
            assignmentPreference: county.assignmentPreference,
            acceptedMethods: county.acceptedMethods,
            signatureRequired: county.signatureRequired,
            attorneyRequired: county.attorneyRequired,
            clerkContactName: county.clerkContactName,
            clerkContactPhone: county.clerkContactPhone,
            clerkContactEmail: county.clerkContactEmail,
            clerkAddress: county.clerkAddress,
            notes: county.notes,
            practiceRunAt: county.practiceRunAt,
            lastVerifiedAt: county.lastVerifiedAt,
            stale: county.stale,
            unknowns: county.unknowns,
            ready: county.ready,
            script: county.script,
          }
        : null,
      /** The clerk's row on this case, when one has been added, so county correspondence can be addressed to it. */
      clerkContact: (() => {
        const c = heirRows.find((h: any) => isCountyContactRole(h.role));
        return c ? { id: c.id, name: c.name } : null;
      })(),

      deceased: d.deceased,
      heirsRequired: d.heirsRequired,
      isDeceased: isDeceased(facts),
      // Where a people search said so. Null for the docket or a person.
      dateOfDeath: d.dateOfDeath ? d.dateOfDeath.toISOString().slice(0, 10) : null,
      deathSource: d.deathSource ?? null,
      // 'possible' puts a check-before-calling warning on the card.
      obituaryMatch: d.obituaryMatch ?? null,
      obituary: d.obituary
        ? {
            url: (d.obituary as any).url ?? null,
            nameInObituary: (d.obituary as any).nameInObituary ?? null,
            dateOfDeath: (d.obituary as any).dateOfDeath ?? null,
            place: (d.obituary as any).place ?? null,
            evidence: (d.obituary as any).evidence ?? '',
          }
        : null,
      competingLien: d.competingLien,

      surplusType: d.surplusType,
      fundLocation: d.fundLocation,

      stage: d.stage,
      tier: tierOf(facts),
      reviewRating: d.reviewRating ?? null,
      reviewReason: d.reviewReason ?? null,
      reviewRatedBy: d.reviewRatedBy ?? null,
      reviewRatedAt: d.reviewRatedAt ?? null,
      dripTrack: dripTrack(facts),

      saleDate: d.saleDate,
      daysSinceSale: daysSinceSale({ saleDate: d.saleDate }),
      salePrice: d.salePrice,
      noticeDate: d.noticeDate,
      noticeConfirmed: d.noticeConfirmed,
      noticeDateSource: d.noticeDateSource ?? null,
      noticeAge: noticeAge(facts),
      // Under two months to the team's day-340 cutoff.
      ...(() => {
        const w = shortWindow(noticeAge(facts), daysSinceSale({ saleDate: d.saleDate }));
        return { shortWindow: w.short, daysToCutoff: w.daysToCutoff };
      })(),
      claimDeadline: claimDeadline(facts),
      daysRemaining: daysRemaining(facts),
      windowElapsedPct: windowElapsedPct(facts),
      certOfDisbursements: d.certOfDisbursements,
      assignmentDeadline: assignmentDeadline(facts),
      assignmentDaysLeft: assignmentDaysLeft(facts),
      lienWindowOpen: lienWindowOpen(facts),

      grossSurplus: d.grossSurplus || 0,
      liens: sortedLiens(facts),
      totalLiens: totalLiens(facts),
      netToClaimant: netToClaimant(facts),
      estFee: estFee(facts),

      arrangement: d.arrangement,
      totalConsideration: consideration(facts),
      pctOfGross: pctOfGross(facts),
      pctOfNet: pctOfNet(facts),
      governingPct: governingPct(facts),
      licensedRepId: d.licensedRepId,

      entitlementVerified: d.entitlementVerified,
      titleSearchComplete: d.titleSearchComplete,
      canQualify: canQualify(facts),
      disclosures: facts.disclosures,
      docs: (d.docs as Record<string, boolean>) || {},
      // The document set: what this claim needs, what is in hand, what is
      // missing. Computed against the claim (an estate needs the death
      // certificate; an entity its papers) so "complete" means filable.
      ...(() => {
        const checklist = this.documents.checklist(
          d.documents || [],
          {
            deceased: isDeceased(facts),
            isEntity: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`),
          },
          // The county's own template versions, since a county package can differ.
          (ctx.templateVersions && (ctx.templateVersions[String(d.county || '').toLowerCase()] || ctx.templateVersions[''])) || {},
        );
        const docs: Record<string, string> = {};
        for (const doc of d.documents || []) docs[doc.kind] = doc.status;
        return {
          documents: checklist.documents,
          docsRequired: checklist.required,
          docsMissing: checklist.missing,
          docsComplete: checklist.complete,
          // What each gated stage still needs, so the panel can say it
          // before a move is tried and the refusal never surprises anyone.
          stageBlocks: stageBlocks(facts, {
            docs,
            complianceBlocks: gate.blocks,
            docsMissing: checklist.missing,
            ...this.attorneyGate(d, { _countyRow: county }),
            ...this.countyGate(d, county),
            submissionMethod: d.submissionMethod,
            submissionTrackingNumber: d.submissionTrackingNumber,
            countyAcknowledgedAt: d.countyAcknowledgedAt,
            checkReceivedAt: d.checkReceivedAt,
            disbursementReportSignedAt: d.disbursementReportSignedAt,
            clearingDueAt: d.clearingDueAt,
            checkSentAt: d.checkSentAt,
          }),
          // The attorney, and the rule that follows from one being engaged.
          attorney: {
            required: d.attorneyRequired ?? county?.attorneyRequired ?? null,
            requiredFrom: d.attorneyRequired != null ? 'case' : county?.attorneyRequired != null ? 'county' : null,
            name: d.attorneyName || null,
            firm: d.attorneyFirm || null,
            phone: d.attorneyPhone || null,
            email: d.attorneyEmail || null,
            source: d.attorneySource || null,
            engagedAt: d.attorneyEngagedAt || null,
            notes: d.attorneyNotes || null,
            engaged: !!(d.attorneyEngagedAt || d.attorneyName),
          },
          /** Who to contact about the claim: the attorney once one is engaged, the clerk otherwise. */
          countyContactVia: d.attorneyEngagedAt || d.attorneyName ? 'attorney' : 'clerk',
        };
      })(),

      compliance: {
        clear: gate.clear,
        blocks: gate.blocks,
        warns: gate.warns,
        rule: gate.rule,
      },

      // The name-first route, for when the address route is exhausted. Built
      // per claimant because it keys on their name and their state.
      nameSearch: nameSearchPlan({
        claimant: `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim(),
        // A province is no use to a US people search; the property's state is.
        ownerState: (!d.ownerMailingCountry && d.ownerMailingState) || lead.propertyState,
        propertyAddress: lead.propertyAddress,
        propertyCity: lead.propertyCity,
        isEntity: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`),
        mailVerdict: d.mailVerdict,
      }),

      claimStatus: d.claimStatus || SurplusClaimStatus.UNKNOWN,
      claimStatusLabel: CLAIM_STATUS_LABEL[(d.claimStatus || SurplusClaimStatus.UNKNOWN) as SurplusClaimStatus],
      surplusAtNotice: d.surplusAtNotice,
      noticeRecipient: d.noticeRecipient,
      ownerMailingStreet: d.ownerMailingStreet,
      ownerMailingCity: d.ownerMailingCity,
      ownerMailingState: d.ownerMailingState,
      ownerMailingZip: d.ownerMailingZip,
      ownerMailingCountry: d.ownerMailingCountry,
      ownerAddressSource: d.ownerAddressSource,
      mailVerdict: d.mailVerdict,
      claimLedger: d.claimLedger || null,
      sourceSystem: d.sourceSystem,
      sourceCaseId: d.sourceCaseId,
      sourceUrl: d.sourceUrl,
      lastPolledAt: d.lastPolledAt,

      phones,
      emails,
      cleanPhoneCount: phones.filter((p: any) => !p.dnc && !p.bad).length,
      dncScrubbedAt: d.dncScrubbedAt,
      contactMismatch: d.contactMismatch,
      mismatchedName: d.mismatchedName,
      // Where the skip trace stands for THIS claimant. Co-claimants on one
      // address get one submission and routinely end differently, so this is
      // per person and never rolled up to the property.
      trace: traceState(d, phones.length + emails.length),
      // When EnformionGo (Endato) last searched this claimant, by name or as
      // an estate. The card asks before buying the same search twice.
      enformionSearchedAt: d.nameSearchedAt || d.deathCheckedAt || null,

      // Who inherited, living first. The counts are what the queue and the card
      // key on; heirs is what the panel renders.
      heirs: heirRows,
      heirCount: heirRows.filter((h: any) => h.isHeir).length,
      livingHeirCount: livingHeirs.length,
      callableHeirCount: callableHeirs.length,
      deceasedHeirCount: heirRows.filter((h: any) => h.isHeir && h.deceased).length,
      /** Relatives, neighbors, friends: people who may know where the claimant is. */
      associateCount: associates.length,
      callableAssociateCount: associates.filter((h: any) => h.callable).length,
      associatesUntried: associates.filter((h: any) => h.contactStatus === 'not_contacted').length,
      doNotCall: d.doNotCall,
      heldAt: d.heldAt || null,
      holdReason: d.holdReason || null,
      /** Set on a pause: the day the cadence brings the file back. */
      holdUntil: d.holdUntil || null,
      callNotes: d.callNotes || '',
      letterMailedAt: d.letterMailedAt,
      letterMailedTo: d.letterMailedTo || null,
      /** The Letters view's hand tick on the mailing address. */
      mailingAddressVerified: !!d.mailingAddressVerifiedAt,
      mailingAddressVerifiedAt: d.mailingAddressVerifiedAt || null,
      /** Our own claim is on file: Claim Filed or a later stage. */
      claimFiled: isClaimFiledStage(d.stage),
      ...this.letterState(d),
      // Two different things, deliberately both here.
      //
      // touchDays/plannedTouches is the WEEKLY PLANNER: boxes somebody ticks to
      // pace their own callbacks. touches/lastTouchedAt is the RECORD: every
      // call placed, text sent and email sent, written by the channel that sent
      // it. The planner says what was intended, the record says what happened,
      // and merging them would let a ticked box look like a placed call.
      touchDays,
      plannedTouches: totalTouches,
      totalTouches,
      touches: lead.touchCount || 0,
      /**
       * Every attempt on record, in one number: calls placed, texts and
       * emails sent, letters mailed and hand marks. The footer used to show
       * the planner's ticked boxes ("0 touches logged") under an Activity tab
       * holding eighteen items.
       */
      touchesLogged:
        (lead._count?.callLogs || 0) +
        (lead._count?.messages || 0) +
        (lead._count?.emails || 0) +
        (lead._count?.surplusTouches || 0) +
        (d.letters || []).length,
      lastTouchedAt: lead.lastTouchedAt,
      // When the claimant last gained a phone or email, and the newest such
      // date across the claimant and everyone filed under them. The board
      // sorts on the second, so a relative's new number surfaces the file.
      contactInfoUpdatedAt: d.contactInfoUpdatedAt || null,
      contactUpdatedAt: latestDate([d.contactInfoUpdatedAt, ...heirRows.map((h: any) => h.contactInfoUpdatedAt)]),

      // Tapped / Not Tapped, and which of the four channels have been tried.
      // Recap scheduled is tapped with a dated follow-up on the books.
      // The monthly update to the claimant. Overdue once they have signed
      // and thirty days have passed with nothing said to them, until the
      // claim is paid or dead. Silence is what loses trust.
      claimantUpdate: (() => {
        const signedStages = [
          SurplusStage.AGREEMENT_SIGNED,
          SurplusStage.PACKAGE_NOTARIZED,
          SurplusStage.CLAIM_FILED,
          SurplusStage.AWAITING_DISBURSEMENT,
          SurplusStage.CHECK_RECEIVED,
        ];
        const applies = signedStages.includes(d.stage as SurplusStage);
        const lastAt: Date | null = d.lastClaimantUpdateAt || d.notaryAgreementSignedAt || null;
        const daysSince = lastAt ? Math.floor((Date.now() - new Date(lastAt).getTime()) / 86_400_000) : null;
        return {
          applies,
          lastAt,
          daysSince,
          overdue: applies && (daysSince === null || daysSince > CLAIMANT_UPDATE_DAYS),
        };
      })(),

      // Every search run for this person, by channel, and what the
      // escalation rule makes of it: were the free routes tried before the
      // paid one, and is a professional tracer worth it here.
      tracing: (() => {
        const attempts = ((d.traceAttempts || []) as any[]).map((a) => ({
          id: a.id,
          heirId: a.heirId || null,
          channel: a.channel,
          channelLabel: SURPLUS_TRACE_CHANNEL_LABEL[a.channel as SurplusTraceChannel] || a.channel,
          source: a.source || null,
          result: a.result,
          summary: a.summary || null,
          cost: a.cost ?? null,
          ranAt: a.ranAt,
        }));
        const own = attempts.filter((a) => !a.heirId);
        const channelsTried = Array.from(new Set(own.map((a) => a.channel)));
        const tier1Done = SURPLUS_TIER1_CHANNELS.some((c) => channelsTried.includes(c));
        const paidRuns = own.filter((a) => a.channel === SurplusTraceChannel.PAID_DB && a.result !== 'skipped');
        const tier = tierOf(facts);
        const lastTier1At =
          own
            .filter((a) => SURPLUS_TIER1_CHANNELS.includes(a.channel as SurplusTraceChannel) && a.result !== 'skipped')
            .map((a) => new Date(a.ranAt).getTime())
            .sort((x, y) => y - x)[0] || null;
        const tier1AgeDays = lastTier1At ? Math.floor((Date.now() - lastTier1At) / 86_400_000) : null;
        return {
          attempts,
          channelsTried,
          tier1Done,
          paidRuns: paidRuns.length,
          /** The course reserves a professional tracer for the big claims. */
          proTracerEligible: tier === SurplusTier.A || tier === SurplusTier.B,
          lastTier1At: lastTier1At ? new Date(lastTier1At) : null,
          tier1AgeDays,
          /**
           * The recheck: nobody has heard from them, there is no number to
           * ring, and the free searches are old enough that the web may have
           * moved on. The cadence cron turns this into a task.
           */
          tier1RecheckDue:
            !d.tappedAt && !d.doNotCall && phones.filter((p) => !p.dnc).length === 0 && tier1AgeDays !== null && tier1AgeDays >= TIER1_RECHECK_DAYS,
          totalCost: attempts.reduce((s, a) => s + (a.cost || 0), 0),
        };
      })(),

      // After the payout: the survey and whether this claimant may be
      // named to the next one.
      survey: {
        sentAt: d.surveySentAt || null,
        returnedAt: d.surveyReturnedAt || null,
        bonusPaidAt: d.surveyBonusPaidAt || null,
        score: d.surveyScore ?? null,
        comments: d.surveyComments || null,
        /** Sent, not back, and past the reminder window. */
        overdue:
          !!d.surveySentAt &&
          !d.surveyReturnedAt &&
          Date.now() - new Date(d.surveySentAt).getTime() > SURVEY_FOLLOW_UP_DAYS * 86_400_000,
      },
      reference: d.reference
        ? {
            id: d.reference.id,
            consented: d.reference.consented,
            consentedAt: d.reference.consentedAt,
            story: d.reference.story,
            quote: d.reference.quote,
            county: d.reference.county,
            amountRecovered: d.reference.amountRecovered,
          }
        : null,

      // The money coming back, live until the claimant's check goes and
      // frozen after. The stats read companyShare off Paid rows.
      disbursement: (() => {
        const calc = this.disbursementFor(d);
        const frozen = !!(d.checkSentAt && d.claimantShare != null);
        return {
          checkReceivedAt: d.checkReceivedAt || null,
          checkAmount: d.checkAmount ?? null,
          /** The percent typed for this claim, or null when the agreement's schedule applies. */
          feePercentOverride: d.feePercent ?? null,
          feeSchedule: surplusFeeScheduleLabel(),
          capPct: gate.rule?.feeCap ?? null,
          expenses: ((d.expenses || []) as any[]).map((e) => ({
            id: e.id,
            kind: e.kind,
            amount: e.amount,
            incurredAt: e.incurredAt,
            note: e.note || null,
          })),
          expensesFromClaimantShare: !!d.expensesFromClaimantShare,
          ...calc,
          ...(frozen ? { claimantShare: d.claimantShare, companyShare: d.companyShare, companyNet: d.companyNet } : {}),
          frozen,
          reportSignedAt: d.disbursementReportSignedAt || null,
          clearingDueAt: d.clearingDueAt || null,
          clearingPassed: !!d.clearingDueAt && new Date(d.clearingDueAt).getTime() <= Date.now(),
          checkSentAt: d.checkSentAt || null,
          checkSentMethod: d.checkSentMethod || null,
          checkSentTrackingNumber: d.checkSentTrackingNumber || null,
        };
      })(),

      // The filing: how the package went and what the county said.
      submission: {
        method: d.submissionMethod || null,
        trackingNumber: d.submissionTrackingNumber || null,
        signatureRequired: d.submissionSignatureRequired ?? null,
        submittedAt: d.submittedAt || null,
        countyAcknowledgedAt: d.countyAcknowledgedAt || null,
        clerkContactName: d.clerkContactName || null,
        clerkStatusNote: d.clerkStatusNote || null,
        additionalDocsRequested: d.additionalDocsRequested || null,
        expectedDisbursementAt: d.expectedDisbursementAt || null,
        /** Days since the filing with no acknowledgement, for the flag. */
        daysUnacknowledged:
          d.submittedAt && !d.countyAcknowledgedAt
            ? Math.floor((Date.now() - new Date(d.submittedAt).getTime()) / 86_400_000)
            : null,
      },

      // Why it died, when it did. Kept so the board's Dead column reads as
      // a list of reasons and a re-listed case says what happened last time.
      /** What "unresponsive" still needs before it is a reason. Empty when it is. */
      deadGateMissing: effortMissing,
      // Sixty days of full effort and nobody reached: offer to pause it.
      pauseOffer: pauseOffer({
        stage: d.stage,
        tappedAt: d.tappedAt,
        heldAt: d.heldAt,
        effortMissing,
        firstEffortAt: this.firstEffortAt(d),
      }),
      deadReason: d.deadReason || null,
      deadReasonLabel: d.deadReason ? SURPLUS_DEAD_REASON_LABEL[d.deadReason as SurplusDeadReason] || d.deadReason : null,
      deadNote: d.deadNote || null,
      deadAt: d.deadAt || null,

      // The notary, and where the appointment stands. The packet reads the
      // document set; this is the person and the dates.
      notary: {
        name: d.notaryName || null,
        phone: d.notaryPhone || null,
        email: d.notaryEmail || null,
        source: d.notarySource || null,
        notes: d.notaryNotes || null,
        agreementSignedAt: d.notaryAgreementSignedAt,
        appointmentAt: d.notaryAppointmentAt,
        appointmentPlace: d.notaryAppointmentPlace || null,
        signedInOrderAt: d.notarySignedInOrderAt,
        /** The fee agreement is signed: the claimant is retained, and the direction to pay may go in the packet. */
        retentionConfirmed: surplusDocumentAtLeast(
          (d.documents || []).find((x: any) => x.kind === SurplusDocumentKind.FEE_AGREEMENT)?.status,
          SurplusDocumentStatus.SIGNED,
        ),
      },
      tappedAt: d.tappedAt,
      rifleAt: d.rifleAt || null,
      contactStatus: !d.tappedAt
        ? 'not_tapped'
        : (lead.tasks || []).some((t: any) => t.dueDate)
          ? 'recap_scheduled'
          : 'tapped',
      channels: {
        called: (lead._count?.callLogs || 0) > 0,
        texted: (lead._count?.messages || 0) > 0,
        emailed: (lead._count?.emails || 0) > 0,
        lettered: !!d.letterMailedAt,
        // A message through a profile, logged by the person who sent it.
        messaged: (d.socialProfiles || []).some((p: any) => !p.heirId && (p.messageCount || 0) > 0),
      },

      // Social profiles: the third route when no phone or address is live.
      // Every profile on the claim, the search links for the claimant, and
      // whether the search has run. Confirmed profiles are contacts; a
      // candidate is offered for a person to check first.
      social: {
        profiles: (d.socialProfiles || []).map((p: any) => ({
          id: p.id,
          heirId: p.heirId || null,
          personName: p.heir?.name || null,
          platform: p.platform,
          platformLabel: platformLabel(p.platform),
          url: p.url,
          handle: p.handle || null,
          displayName: p.displayName || null,
          status: p.status,
          confidence: p.confidence || null,
          evidence: p.evidence || null,
          foundBy: p.foundBy,
          messageCount: p.messageCount || 0,
          lastMessagedAt: p.lastMessagedAt || null,
          messageUrl: messageUrl(p),
        })),
        links: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`)
          ? []
          : socialSearchLinks(
              // The person, not the estate: "Estate of Odessa Rainwater" finds nobody.
              `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.replace(/^\s*(?:the\s+)?estate\s+of\s+/i, '').trim(),
              // The owner's own town only. The property's town is where the
              // tax sale was, not where they live, and narrowing by it found nobody.
              d.ownerMailingCity || null,
              d.ownerMailingState || lead.propertyState,
            ),
        searchedAt: d.socialSearchedAt || null,
        lastSearch: d.socialSearch
          ? {
              searched: (d.socialSearch as any).searched || null,
              note: (d.socialSearch as any).note || null,
              found: ((d.socialSearch as any).profiles || []).length,
              // What tells this person from a namesake, each with the
              // Facebook search it suggests.
              leads: (((d.socialSearch as any).leads || []) as any[]).map((l) => ({
                kind: l.kind,
                value: l.value,
                detail: l.detail || null,
                searchUrl: leadSearchUrl(
                  l,
                  `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim(),
                  d.ownerMailingCity || null,
                  d.ownerMailingState || lead.propertyState,
                ),
              })),
            }
          : null,
      },
      channelsMissing: CHANNELS.filter((c) => {
        const tried = {
          called: (lead._count?.callLogs || 0) > 0,
          texted: (lead._count?.messages || 0) > 0,
          emailed: (lead._count?.emails || 0) > 0,
          lettered: !!d.letterMailedAt,
        };
        return !tried[c];
      }),
      credibilitySentAt: d.credibilitySentAt,
      credibilityChannels: d.credibilityChannels ? String(d.credibilityChannels).split(',') : [],

      // The next thing somebody has committed to doing on this claimant, and
      // whether it has slipped. Open tasks only, soonest first.
      // The course's Next action and Due. Tasks are soonest first, so this
      // is whatever somebody committed to doing next.
      nextTask: lead.tasks?.[0]
        ? {
            id: lead.tasks[0].id,
            title: lead.tasks[0].title,
            dueDate: lead.tasks[0].dueDate,
            userId: lead.tasks[0].userId || null,
            userName: lead.tasks[0].user?.firstName || null,
          }
        : null,
      openTaskCount: lead.tasks?.length || 0,
      overdueTaskCount: (lead.tasks || []).filter(
        (t: any) => t.dueDate && new Date(t.dueDate).getTime() < Date.now(),
      ).length,

      createdAt: lead.createdAt,
      ...this.workRank(d, facts, phones),
      ...this.queueOf(
        d,
        lead,
        phones,
        traceState(d, phones.length + emails.length),
        livingHeirs.length,
        callableHeirs.length,
        associates.filter((h: any) => h.callable).length,
      ),
    };
    // What the case still has to settle, read off the row itself, and what
    // to do about it when nobody has set a next action.
    const questions = caseQuestions(row);
    // What the outreach rules say about the case, for the panel to show
    // before somebody sends by hand. A manual send is warned, never refused.
    const outreach = caseOutreach(row as any, { channel: 'call' });
    return {
      ...row,
      outreachWarning: outreach.ok ? null : outreach.detail,
      questions,
      suggestions: caseSuggestions(row, questions),
    };
  }

  /**
   * The letter history and where the cadence stands.
   *
   * Due means: nobody has replied, there is an address to write to, and
   * either no letter has gone out or the last one is older than the file's
   * cadence. Escalate means the course's rule: after three unanswered
   * standard letters, the next one goes Priority or FedEx so it is actually
   * opened.
   */
  /**
   * What has been tried on this claimant, for the effort gate before Dead.
   * Attempts against an heir or an associate do not count: the claimant is
   * the one being called unresponsive.
   */
  /**
   * When the claimant was first worked: the earliest logged search or letter
   * aimed at them. Calls are not dated here, and every file the pause rule
   * looks at has had a search and a letter by then anyway.
   */
  private firstEffortAt(d: any): Date | null {
    const times = [
      ...((d.traceAttempts || []) as any[]).filter((a) => !a.heirId && a.result !== 'skipped').map((a) => a.ranAt),
      ...((d.letters || []) as any[]).filter((l) => !l.heirId).map((l) => l.mailedAt),
    ]
      .filter(Boolean)
      .map((t) => new Date(t).getTime());
    return times.length ? new Date(Math.min(...times)) : null;
  }

  private deadEffort(lead: any, d: any) {
    const own = ((d.traceAttempts || []) as any[]).filter((a) => !a.heirId && a.result !== 'skipped');
    return {
      channelsTried: Array.from(new Set(own.map((a) => String(a.channel)))),
      letterCount: ((d.letters || []) as any[]).length,
      callCount: lead._count?.callLogs || 0,
    };
  }

  private letterState(d: any) {
    const letters = ((d.letters || []) as any[]).map((l) => ({
      id: l.id,
      mailedAt: l.mailedAt,
      recipientName: l.recipientName || null,
      address: l.address || null,
      mailType: l.mailType || 'standard',
      trackingNumber: l.trackingNumber || null,
      templateKind: l.templateKind || null,
      templateVersion: l.templateVersion ?? null,
      heirId: l.heirId || null,
      note: l.note || null,
      returnedAt: l.returnedAt || null,
    }));
    const cadence = d.letterCadenceDays || DEFAULT_LETTER_CADENCE_DAYS;
    // The clock is the claimant's own. A letter to a living claimant's son is
    // not a letter to the claimant, and counting it hid that the claimant was
    // overdue. A dead claimant cannot be written to, so there the heirs'
    // envelopes are the claim's letters and still count.
    const estate = !!d.deceased || !!d.heirsRequired;
    const clockLetters = estate ? letters : letters.filter((l) => !l.heirId);
    const last = clockLetters[0]?.mailedAt ? new Date(clockLetters[0].mailedAt) : null;
    const dueAt = last ? new Date(last.getTime() + cadence * 86_400_000) : null;
    const hasAddress = !!(d.ownerMailingStreet || d.letterMailedTo);
    // The course's RETURNED MAIL rule: a letter that came back means that
    // address is dead, so nothing more goes to it. Due again only once a
    // different address is on file.
    const mailReturned = mailReturnedToCurrentAddress(d);
    const replied = !!d.tappedAt;
    const standardUnanswered = replied ? 0 : clockLetters.filter((l) => l.mailType === 'standard').length;
    return {
      letters,
      letterCount: letters.length,
      letterCadenceDays: cadence,
      letterDueAt: dueAt,
      letterDue: !replied && hasAddress && !mailReturned && !d.doNotCall && (!last || dueAt!.getTime() <= Date.now()),
      mailReturned,
      escalateMail: standardUnanswered >= LETTER_ESCALATE_AFTER,
    };
  }

  /**
   * Which work queue this claimant is in, and why. Computed per request like
   * workScore, so a rule change lands on the next page load rather than needing
   * a backfill over every row.
   */
  private queueOf(
    d: any,
    lead: any,
    phones: { dnc?: string | null }[],
    trace: { state: string },
    livingHeirCount = 0,
    callableHeirCount = 0,
    callableAssociateCount = 0,
  ) {
    const f = {
      claimStatus: d.claimStatus,
      cleanPhoneCount: phones.filter((p: any) => !p.dnc && !p.bad).length,
      doNotCall: d.doNotCall,
      isEntity: ENTITY_NAME.test(`${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`),
      traceState: trace.state,
      mailVerdict: d.mailVerdict,
      ownerMailingStreet: d.ownerMailingStreet,
      // A dead claimant cannot sign, so the queue asks for heirs before it asks
      // for a phone number.
      isDeceased: !!d.deceased || !!d.heirsRequired,
      livingHeirCount,
      callableHeirCount,
      callableAssociateCount,
      claimOnFile: claimOnFile(d),
      onHold: !!d.heldAt,
      holdReason: d.holdReason || null,
      holdUntil: d.holdUntil || null,
      // A letter that came back is not one the claim is waiting on.
      letterMailed: !!d.letterMailedAt && !((d.letters || []).length && (d.letters || []).every((l: any) => l.returnedAt)),
      idiPendingBatch: d.batchMembers?.[0]?.batch?.number != null ? idiBatchCode(d.batchMembers[0].batch.number) : null,
      // The newest IDI search came back empty and nothing found them since.
      idiMissed:
        trace.state === 'no_person' &&
        (d.traceAttempts || []).find((a: any) => a.source === 'IDI')?.result === 'nothing',
      idiAddressesLeft: idiAddressesLeft(d, lead),
      idiSearched: (d.traceAttempts || []).some((a: any) => a.source === 'IDI'),
      ...this.idiReadiness(d, lead),
      idiTried: (d.addresses || []).filter((a: any) => a.status === SURPLUS_ADDRESS_STATUS.hit || a.status === SURPLUS_ADDRESS_STATUS.miss).length,
    };
    const queue = queueOf(f);
    return { queue, queueLabel: queueLabelOf(f, queue), queueReason: queueReason(f), idiPendingBatch: f.idiPendingBatch };
  }

  /**
   * Whether the IDI export could send this claimant, the way exportBatch
   * decides it: a name it can search and a US address (or a house) nobody has
   * sent. And the day they join the batch when they are not yet day 110 off
   * the notice. Without this the queue said Send to IDI for 21 A Tier
   * claimants on 2026-11-05 that the export was always going to skip.
   */
  private idiReadiness(d: any, lead: any): { idiBlockReason: string | null; idiFrom: Date | null } {
    const name = cleanIdiClaimant(lead.sellerFirstName, lead.sellerLastName);
    const next = 'reason' in name ? name : nextIdiAddress({ ...lead, surplusDetail: d });
    const clock = d.noticeDate || d.saleDate;
    const from = clock ? new Date(new Date(clock).getTime() + TRACE_MIN_AGE_DAYS * 86_400_000) : null;
    return {
      idiBlockReason: 'reason' in next ? next.reason : null,
      idiFrom: from && from.getTime() > Date.now() ? from : null,
    };
  }

  /**
   * The call-now ranking. Computed here rather than stored so a weighting
   * change takes effect on the next page load instead of needing a backfill.
   */
  private workRank(
    d: any,
    facts: Parameters<typeof netToClaimant>[0],
    phones: { dnc?: string | null }[],
  ) {
    const wf = {
      claimStatus: d.claimStatus,
      netToClaimant: netToClaimant(facts),
      cleanPhoneCount: phones.filter((p: any) => !p.dnc && !p.bad).length,
      mailVerdict: d.mailVerdict,
      daysRemaining: daysRemaining(facts),
      contactMismatch: d.contactMismatch,
      doNotCall: d.doNotCall,
    };
    return { workScore: workScore(wf), workReason: workReason(wf) };
  }
}

/**
 * Collapse per-claimant lead rows into one entry per subject property.
 *
 * A group is a CASE, not an address: two parcels can share a street line
 * ("0 HARDEE ST" is a placeholder the tax roll reuses), and two separate sales
 * of the same parcel in different years are two different pots of money. The
 * case number is the thing that identifies one surplus, with the parcel and
 * then the address as fallbacks for sources that ship no case number.
 *
 * Shared facts (the property, the money, the clock, the claim status) come off
 * the case and are identical across its claimants, so they are lifted to the
 * group. Per-person facts (phones, mismatch flags, touches) stay on each
 * claimant and are worked in the panel.
 */
/**
 * The most recent of some dates, or null. Compares instants: a bare sort()
 * on Date objects orders them by their string form, which starts with the
 * weekday, so "Thu" beat "Fri" whatever the dates were.
 */
export function latestDate(values: (Date | string | null | undefined)[]): Date | null {
  let best: Date | null = null;
  for (const v of values) {
    if (!v) continue;
    const at = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(at.getTime())) continue;
    if (!best || at.getTime() > best.getTime()) best = at;
  }
  return best;
}

/** Letters and mailing addresses compared without case, spacing or punctuation. */
function addressKey(v: string | null | undefined): string {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

/**
 * Whether the claimant's mailing address on file today is one a letter came
 * back from. Only the claimant's own envelopes count: a relative's returned
 * letter says nothing about the claimant's address.
 */
export function mailReturnedToCurrentAddress(d: any): boolean {
  const current = addressKey(
    [d.ownerMailingStreet, d.ownerMailingCity, [d.ownerMailingState, d.ownerMailingZip].filter(Boolean).join(' '), d.ownerMailingCountry]
      .filter(Boolean)
      .join(', '),
  );
  const street = addressKey(d.ownerMailingStreet);
  return ((d.letters || []) as any[]).some((l) => {
    if (!l.returnedAt || l.heirId) return false;
    const sent = addressKey(l.address);
    if (!sent) return false;
    // The envelope's address as recorded, or one that starts with the street
    // on file today: a typed address can differ in the city or ZIP line.
    return sent === current || (!!street && sent.startsWith(street));
  });
}

/**
 * What each column header on the surplus board sorts on, by the column's key.
 * Here and not in the browser because the board pages: a browser sort only
 * reorders the page it has, so "lowest surplus" read $65K with $18K on page 3.
 */
const BOARD_COLUMN_SORTS = new Map<string, (g: any) => string | number>([
  // Call now first, then the research queues; inside a queue, call order.
  ['queue', (g) => SURPLUS_QUEUE_RANK[g.queue as SurplusQueue] ?? 0],
  ['property', (g) => g.claimantNames?.[0] || g.address || ''],
  ['surplus', (g) => g.grossSurplus ?? 0],
  ['age', (g) => g.daysSinceSale ?? -1],
  ['claimStatus', (g) => g.workScore],
  ['reach', (g) => (g.needsHeirs ? 1 : g.anyContactable ? 3 : g.anyMismatch ? 0 : 2)],
  // Never touched counts as the longest ago.
  ['touches', (g) => (g.lastTouchedAt ? new Date(g.lastTouchedAt).getTime() : Number.MIN_SAFE_INTEGER)],
  ['contactUpdated', (g) => (g.contactUpdatedAt ? new Date(g.contactUpdatedAt).getTime() : 0)],
]);

/**
 * Sort the board's properties by a column header. An unknown column leaves the
 * order alone. Ties go in call order, then by case, so a column with few values
 * (Reach has four) cannot show a property on two pages or on none.
 */
export function sortByBoardColumn(groups: any[], column?: string, dir?: string): any[] {
  const value = column ? BOARD_COLUMN_SORTS.get(column) : undefined;
  if (!value) return groups;
  const sign = dir === 'asc' ? 1 : -1;
  return [...groups].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    const byColumn =
      typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
    return byColumn * sign || callOrder(a, b) || String(a.key).localeCompare(String(b.key));
  });
}

/**
 * Names with the duplicates dropped, case and punctuation aside. The first
 * spelling wins, so the card shows the name as the best-ranked lead has it.
 */
export function distinctNames(names: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of names) {
    const name = String(n || '').trim();
    if (!name) continue;
    const key = name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/**
 * Too early to approach: the notice, or the sale where no notice has been
 * read, is under SURPLUS_EARLY_DAYS old. The same rule the list's hideEarly
 * applies in SQL, so the chip's split matches what the board hides.
 */
export function isTooEarly(r: { noticeAge?: number | null; daysSinceSale?: number | null }): boolean {
  const age = r.noticeAge ?? r.daysSinceSale;
  return age != null && age < SURPLUS_EARLY_DAYS;
}

export function groupByProperty(rows: any[]): any[] {
  const norm =(v: any) => String(v || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const byKey = new Map<string, any[]>();

  for (const r of rows) {
    const key =
      norm(r.county) + '|' + (norm(r.caseNumber) || norm(r.parcelId) || norm(r.address));
    byKey.set(key, [...(byKey.get(key) || []), r]);
  }

  return [...byKey.entries()].map(([key, members]) => {
    // The best-ranked claimant leads the group: it is the one that decides where
    // the property sorts, and the one whose reason explains the placement.
    const ranked = [...members].sort((a, b) => b.workScore - a.workScore);
    const head = ranked[0];
    return {
      key,
      // ── Shared: the case ──
      county: head.county,
      caseNumber: head.caseNumber,
      parcelId: head.parcelId,
      address: head.address,
      city: head.city,
      state: head.state,
      zip: head.zip,
      sourceUrl: head.sourceUrl,
      sourceSystem: head.sourceSystem,
      lastPolledAt: head.lastPolledAt,

      // ── Shared: where the notice went ──
      noticeRecipient: head.noticeRecipient,
      ownerMailingStreet: head.ownerMailingStreet,
      ownerMailingCity: head.ownerMailingCity,
      ownerMailingState: head.ownerMailingState,
      ownerMailingZip: head.ownerMailingZip,
      ownerMailingCountry: head.ownerMailingCountry,
      ownerAddressSource: head.ownerAddressSource,

      // ── Shared: the money and the clock ──
      grossSurplus: head.grossSurplus,
      surplusAtNotice: head.surplusAtNotice,
      netToClaimant: head.netToClaimant,
      estFee: head.estFee,
      saleDate: head.saleDate,
      daysSinceSale: head.daysSinceSale,
      noticeDate: head.noticeDate,
      /** Days since the notice. Was missing from the group, so the stats' "new, 7 days" and early counts fell back to the sale. */
      noticeAge: head.noticeAge,
      noticeConfirmed: head.noticeConfirmed,
      noticeDateSource: head.noticeDateSource,
      daysRemaining: head.daysRemaining,
      windowElapsedPct: head.windowElapsedPct,
      lienWindowOpen: head.lienWindowOpen,

      // ── Shared: how the case stands ──
      claimStatus: head.claimStatus,
      claimStatusLabel: head.claimStatusLabel,
      mailVerdict: head.mailVerdict,
      claimLedger: head.claimLedger,
      tier: head.tier,
      // One rating per case, so the members agree; the best one wins if a
      // hand edit ever left them apart.
      ...(() => {
        const rated = members.find((m) => m.reviewRating === 'A') || members.find((m) => m.reviewRating === 'B');
        return {
          reviewRating: rated?.reviewRating ?? null,
          reviewReason: rated?.reviewReason ?? null,
          reviewRatedBy: rated?.reviewRatedBy ?? null,
          reviewRatedAt: rated?.reviewRatedAt ?? null,
        };
      })(),
      dripTrack: head.dripTrack,
      surplusType: head.surplusType,
      fundLocation: head.fundLocation,
      compliance: head.compliance,

      // The property sorts on its best claimant, and says why.
      workScore: head.workScore,
      workReason: head.workReason,

      // ── Per person ──
      claimants: ranked,
      claimantCount: ranked.length,
      /**
       * Names for the card, so the group reads as one property with N owners.
       * Distinct: the clerk lists a co-owner once per deed line, so one person
       * can be two leads on one case, and "Douglas G., Douglas G." read as a
       * bug. Both leads stay in `claimants`; the card says the name once.
       */
      claimantNames: distinctNames(ranked.map((m) => m.claimant)),
      /** The people around these claims the search box found, when it found any. */
      searchMatches: ranked.flatMap((m: any) => m.searchMatches || []),
      /** Rolled up so the card can show contact state without opening. */
      anyContactable: ranked.some((m) => m.cleanPhoneCount > 0),
      anyMismatch: ranked.some((m) => m.contactMismatch),
      /** Claimants nothing has been submitted for. Distinct from "no numbers". */
      untracedCount: ranked.filter((m) => m.trace?.state === 'never').length,
      /** How many claimants have had a letter, and the most recent date, for the card. */
      letterMailedCount: ranked.filter((m: any) => m.letterMailedAt).length,
      letterCount: ranked.reduce((n: number, m: any) => n + (m.letterCount || 0), 0),
      letterDue: ranked.some((m: any) => m.letterDue && m.workScore > 0),
      escalateMail: ranked.some((m: any) => m.escalateMail),
      claimantUpdateOverdue: ranked.some((m: any) => m.claimantUpdate?.overdue),
      letterMailedAt: latestDate(ranked.map((m: any) => m.letterMailedAt)),
      // Summed and maxed across the claimants, since the property is worked as
      // one thing even though each claimant is contacted separately.
      touches: ranked.reduce((n: number, m: any) => n + (m.touches || 0), 0),
      lastTouchedAt: latestDate(ranked.map((m: any) => m.lastTouchedAt)),
      contactUpdatedAt: latestDate(ranked.map((m: any) => m.contactUpdatedAt)),
      // Contact state rolled up: the property is tapped if anyone on it has
      // replied, and a channel counts as tried if it was tried on anyone.
      contactStatus: ranked
        .map((m: any) => m.contactStatus || 'not_tapped')
        .sort((a: string, b: string) => (CONTACT_RANK[b] || 0) - (CONTACT_RANK[a] || 0))[0],
      tappedAt: ranked.map((m: any) => m.tappedAt).filter(Boolean).sort().pop() || null,
      channels: CHANNELS.reduce((acc: Record<string, boolean>, c) => {
        acc[c] = ranked.some((m: any) => m.channels?.[c]);
        return acc;
      }, {}),
      channelsMissing: CHANNELS.filter((c) => !ranked.some((m: any) => m.channels?.[c])),
      credibilitySentAt: ranked.map((m: any) => m.credibilitySentAt).filter(Boolean).sort().pop() || null,
      // The soonest open task across the claimants, so the board can sort on
      // what is due next and flag what has slipped.
      nextTask: ranked
        .map((m: any) => m.nextTask)
        .filter((t: any) => t && t.dueDate)
        .sort((a: any, b: any) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0] || null,
      openTaskCount: ranked.reduce((n: number, m: any) => n + (m.openTaskCount || 0), 0),
      overdueTaskCount: ranked.reduce((n: number, m: any) => n + (m.overdueTaskCount || 0), 0),
      /** Whoever owns any claimant on the property, so the board can say whose it is. */
      ownerNames: Array.from(new Set(ranked.map((m: any) => m.ownerName).filter(Boolean))),
      // A property takes its most actionable claimant's queue, since that is
      // the work it represents: one callable owner makes the house callable
      // even when their co-owner is a dead end.
      //
      // Ranked by QUEUE, not by work score. Those are different orderings and
      // the difference showed on 1624 W 35th St: a deceased claimant with no
      // heirs on file outranked her co-owner whose son had just been found with
      // four numbers, so the card read "Find the heirs, nobody can sign yet"
      // about a house somebody could ring that morning.
      ...(() => {
        const best = ranked.reduce((a: any, b: any) =>
          (SURPLUS_QUEUE_RANK[b.queue as SurplusQueue] ?? 0) >
          (SURPLUS_QUEUE_RANK[a.queue as SurplusQueue] ?? 0)
            ? b
            : a,
        );
        return {
          queue: best.queue,
          queueLabel: best.queueLabel,
          queueReason: best.queueReason,
        };
      })(),
      /** How many claimants sit in each queue, for the card. */
      queueCounts: ranked.reduce((acc: Record<string, number>, m: any) => {
        acc[m.queue] = (acc[m.queue] || 0) + 1;
        return acc;
      }, {}),
      allDeceased: ranked.every((m) => m.isDeceased),
      anyDeceased: ranked.some((m) => m.isDeceased),
      // The claimants share a sale and a notice, so the window is the
      // property's. Taken as the tightest one in case a date differs.
      shortWindow: ranked.some((m: any) => m.shortWindow),
      daysToCutoff: ranked.reduce(
        (lo: number | null, m: any) => (m.daysToCutoff == null ? lo : lo == null ? m.daysToCutoff : Math.min(lo, m.daysToCutoff)),
        null,
      ),
      // Heirs rolled up across the claimants, so a card can say "2 deceased, 2
      // heirs" instead of leaving somebody to open the panel to find out there
      // is nobody alive to ring.
      heirCount: ranked.reduce((n: number, m: any) => n + (m.heirCount || 0), 0),
      livingHeirCount: ranked.reduce((n: number, m: any) => n + (m.livingHeirCount || 0), 0),
      callableHeirCount: ranked.reduce((n: number, m: any) => n + (m.callableHeirCount || 0), 0),
      /**
       * A dead claimant with nobody on file to inherit. The state that used to
       * be invisible: the card showed "no number" and the queue said name
       * search, when the actual next step is finding the probate case.
       */
      needsHeirs: ranked.some((m: any) => m.isDeceased && !(m.livingHeirCount || 0)),
      /**
       * Relatives with a number on those estates. IDI files a dead claimant's
       * family as relatives, not heirs, so "no heir confirmed" is usually a
       * list of people to call, not an empty file.
       */
      heirSearchRelatives: ranked
        .filter((m: any) => m.isDeceased && !(m.livingHeirCount || 0))
        .reduce((n: number, m: any) => n + (m.callableAssociateCount || 0), 0),
      // The stage the property is furthest along on.
      stage: head.stage,
    };
  });
}

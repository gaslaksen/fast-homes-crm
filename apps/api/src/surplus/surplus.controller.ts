import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query, Headers,
  UseInterceptors, UploadedFile, BadRequestException, NotFoundException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { memoryStorage } from 'multer';
import * as jwt from 'jsonwebtoken';
import { SurplusHeirsService } from './surplus-heirs.service';
import { SurplusService } from './surplus.service';
import { SurplusImportService } from './surplus-import.service';
import { SurplusIngestService } from './surplus-ingest.service';
import { SurplusSkiptraceService } from './surplus-skiptrace.service';
import { SurplusEndatoService } from './surplus-endato.service';
import { SurplusObituaryService } from './surplus-obituary.service';
import { SurplusNoticeService } from './surplus-notice.service';
import { SurplusSocialService } from './surplus-social.service';
import { SurplusIdiService } from './surplus-idi.service';
import { SurplusTemplatesService } from './surplus-templates.service';
import { SurplusCredibilityService, CredibilitySendInput } from './surplus-credibility.service';
import { SurplusCountiesService, ACCEPTED_METHOD_LABEL } from './surplus-counties.service';
import { SurplusDocumentsService, DOCUMENT_MIME_TYPES, DOCUMENT_MAX_BYTES } from './surplus-documents.service';
import { StorageService } from '../storage/storage.service';
import { SurplusCadenceService } from './surplus-cadence.service';
import { SurplusOutreachService } from './surplus-outreach.service';
import { COMPLIANCE_RULES, DISCLOSURE_LABELS, FL_COUNTIES, SURPLUS_FLOOR } from './surplus-compliance';
import { SurplusNumbersService } from './surplus-numbers.service';
import { SurplusPruneService } from './surplus-prune.service';
import { SurplusSessionService } from './surplus-session.service';
import { SurplusPrintRunService } from './surplus-print-run.service';
import { SurplusRatingService } from './surplus-rating.service';

/**
 * A probate filing upload. PDFs only and capped, because this goes straight to
 * a vision model: a wrong file type wastes a call and a huge one fails halfway.
 */
/** A claim document: scans and photos of paper, capped at 20 MB. */
const DOCUMENT_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  fileFilter: (_req: any, file: any, cb: any) => {
    if (DOCUMENT_MIME_TYPES.includes(file.mimetype) || /\.(pdf|jpe?g|png|heic|webp)$/i.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new BadRequestException('Upload a PDF or an image (JPEG, PNG, HEIC, WebP)'), false);
    }
  },
  limits: { fileSize: DOCUMENT_MAX_BYTES },
};

const PDF_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  fileFilter: (_req: any, file: any, cb: any) => {
    if (file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname)) cb(null, true);
    else cb(new BadRequestException('Only PDF files are allowed'), false);
  },
  limits: { fileSize: 12 * 1024 * 1024 },
};

const IMPORT_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  fileFilter: (_req: any, file: any, cb: any) => {
    const allowed = [
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/octet-stream',
    ];
    if (allowed.includes(file.mimetype) || file.originalname.match(/\.(csv|xlsx|xls)$/i)) {
      cb(null, true);
    } else {
      cb(new BadRequestException('Only CSV and Excel files are allowed'), false);
    }
  },
  limits: { fileSize: 50 * 1024 * 1024 },
};

@Controller('surplus')
export class SurplusController {
  constructor(
    private surplus: SurplusService,
    private importService: SurplusImportService,
    private ingest: SurplusIngestService,
    private skiptrace: SurplusSkiptraceService,
    private heirs: SurplusHeirsService,
    private templates: SurplusTemplatesService,
    private credibility: SurplusCredibilityService,
    private counties: SurplusCountiesService,
    private documents: SurplusDocumentsService,
    private storage: StorageService,
    private cadence: SurplusCadenceService,
    private endato: SurplusEndatoService,
    private obituary: SurplusObituaryService,
    private social: SurplusSocialService,
    private idi: SurplusIdiService,
    private outreach: SurplusOutreachService,
    private numbers: SurplusNumbersService,
    private config: ConfigService,
    private notice: SurplusNoticeService,
    private prune: SurplusPruneService,
    private session: SurplusSessionService,
    private printRun: SurplusPrintRunService,
    private ratings: SurplusRatingService,
  ) {}

  /**
   * BatchData and Endato (EnformionGo) were dropped on 2026-10-31: neither
   * produced usable contacts, and skip tracing runs through IDI batches now.
   * Their endpoints stay for the one-off repair runs, behind a switch, so a
   * stale button or a saved request cannot quietly start spending again.
   */
  private retiredVendors(): void {
    if (this.config.get<string>('SURPLUS_LEGACY_VENDORS') === 'true') return;
    throw new BadRequestException(
      'BatchData and EnformionGo are retired. Skip tracing runs through IDI batches: select the claimants on the board and use Export for IDI. Set SURPLUS_LEGACY_VENDORS=true to run the old vendors.',
    );
  }

  private decodeToken(authHeader?: string): { userId?: string; organizationId?: string } {
    try {
      const token = authHeader?.replace('Bearer ', '');
      if (!token) return {};
      return (jwt.decode(token) as any) || {};
    } catch {
      return {};
    }
  }

  @Get()
  async list(
    @Headers('authorization') authHeader?: string,
    @Query('search') search?: string,
    @Query('tier') tier?: string,
    @Query('queue') queue?: string,
    @Query('rating') rating?: string,
    @Query('stage') stage?: string,
    @Query('claimantType') claimantType?: string,
    @Query('county') county?: string,
    @Query('band') band?: string,
    @Query('noticeAge') noticeAge?: string,
    @Query('hideEarly') hideEarly?: string,
    @Query('lienWindow') lienWindow?: string,
    @Query('group') group?: string,
    @Query('claimStatus') claimStatus?: string,
    @Query('hideRetired') hideRetired?: string,
    @Query('blockedOnly') blockedOnly?: string,
    @Query('hideDead') hideDead?: string,
    @Query('hideDnc') hideDnc?: string,
    @Query('contact') contact?: string,
    @Query('missingChannel') missingChannel?: string,
    @Query('letterDue') letterDue?: string,
    @Query('letters') letters?: string,
    @Query('lettersNotSent') lettersNotSent?: string,
    @Query('lettersPastCallDay') lettersPastCallDay?: string,
    @Query('updateOverdue') updateOverdue?: string,
    @Query('estate') estate?: string,
    @Query('competingLien') competingLien?: string,
    @Query('shortWindow') shortWindow?: string,
    @Query('underYear') underYear?: string,
    @Query('batch') batch?: string,
    @Query('mine') mine?: string,
    @Query('sort') sort?: string,
    @Query('sortColumn') sortColumn?: string,
    @Query('sortDir') sortDir?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const num = (v?: string) => (v == null || v === '' ? undefined : Number(v));
    return this.surplus.list({
      organizationId,
      ownerId: mine === 'true' && userId ? userId : undefined,
      search,
      tier,
      queue,
      rating,
      stage,
      claimantType,
      county,
      band,
      noticeAge,
      hideEarly: hideEarly === 'true',
      lienWindow,
      group,
      claimStatus,
      hideRetired: hideRetired !== 'false',
      blockedOnly: blockedOnly === 'true',
      hideDead: hideDead === 'true',
      hideDnc: hideDnc === 'true',
      contact,
      missingChannel: missingChannel === 'true',
      letterDue: letterDue === 'true',
      letters: letters === 'true',
      lettersNotSent: lettersNotSent === 'true',
      lettersPastCallDay: lettersPastCallDay === 'true',
      updateOverdue: updateOverdue === 'true',
      estate: estate === 'true',
      competingLien: competingLien === 'true',
      shortWindow: shortWindow === 'true',
      underYear: underYear === 'true',
      batchId: batch || undefined,
      sort,
      sortColumn,
      sortDir,
      page: num(page),
      pageSize: num(pageSize),
      // The board reloads this after every save; see SurplusRowCache.
      useRowCache: true,
    });
  }

  @Get('stats')
  async stats(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.stats(organizationId);
  }

  /**
   * The compliance table itself, so the board can show WHY a send is blocked
   * and when the rule was last checked rather than just refusing.
   */
  @Get('compliance-rules')
  async rules() {
    return {
      rules: COMPLIANCE_RULES,
      disclosureLabels: DISCLOSURE_LABELS,
      counties: FL_COUNTIES,
      surplusFloor: SURPLUS_FLOOR,
    };
  }

  /**
   * The last few county poll runs, for the health strip on the board. A poll
   * that has been failing for a week should be visible without reading logs.
   */
  @Get('poll-runs')
  async pollRuns(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    // The last few runs, plus each county's latest cron run and latest
    // successful pull, so no feed falls out of the window on a busy Monday.
    const [recent, latest] = await Promise.all([
      this.ingest.recentRuns(organizationId),
      this.ingest.latestCronRuns(organizationId),
    ]);
    const byId = new Map([...recent, ...latest].map((r) => [r.id, r]));
    return {
      runs: [...byId.values()].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime()),
      // Cadence travels with the source so the board can judge staleness per
      // feed: a weekly pull is not late after thirty hours.
      sources: this.ingest
        .adapters()
        .map((a) => ({ key: a.key, county: a.county, cadence: a.cadence })),
    };
  }

  /**
   * Connect rate by weekday and hour for surplus calls, so the team's best
   * calling windows come from the call log rather than a hunch.
   */
  @Get('call-stats')
  async callStats(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.callStats(organizationId);
  }

  /**
   * Run the two follow-up cadences now rather than at 6:15. For checking
   * the rule against real claims without waiting for the morning.
   */
  @Post('cadence/run')
  async runCadence() {
    return this.cadence.runOnce();
  }

  // ── Scripts and letters, versioned ────────────────────────────────────────

  /** Every template kind with its active version, or the built-in default. */
  @Get('templates')
  async listTemplates(@Query('county') county?: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.templates.list(organizationId, county);
  }

  @Get('templates/:kind/versions')
  async templateVersions(
    @Param('kind') kind: string,
    @Query('county') county?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.templates.versions(organizationId, kind, county);
  }

  /** Save an edit as the next version and make it the active one, for one county or for all. */
  @Post('templates/:kind')
  async saveTemplate(
    @Param('kind') kind: string,
    @Body() body: { body: string; name?: string; subject?: string; notes?: string; county?: string | null },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.templates.save(organizationId, kind, body, userId);
  }

  /** Make an earlier version the active one again. */
  @Post('templates/:kind/activate')
  async activateTemplate(
    @Param('kind') kind: string,
    @Body() body: { version: number; county?: string | null },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.templates.activate(organizationId, kind, Number(body?.version), body?.county);
  }

  // ── Counties ──────────────────────────────────────────────────────────────

  /**
   * What each county requires to file. Seeded from the code list on first
   * read; the feed key says which counties have an automated pull.
   */
  @Get('counties')
  async listCounties(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const feeds = this.ingest.adapters();
    const counties = await this.counties.list(organizationId);
    return {
      counties: counties.map((c) => ({
        ...c,
        feedKey: feeds.find((a) => a.county.toLowerCase() === c.name.toLowerCase())?.key || null,
      })),
      methodLabels: ACCEPTED_METHOD_LABEL,
    };
  }

  @Post('counties')
  async createCounty(@Body() body: { name: string }, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.create(organizationId, body?.name);
  }

  @Patch('counties/:countyId')
  async updateCounty(
    @Param('countyId') countyId: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.update(countyId, body || {}, organizationId);
  }

  /** The county's own claim form, stored. PDF only. */
  @Post('counties/:countyId/claim-form')
  @UseInterceptors(FileInterceptor('file', PDF_UPLOAD_OPTIONS))
  async uploadCountyForm(
    @Param('countyId') countyId: string,
    @UploadedFile() file: Express.Multer.File,
    @Headers('authorization') authHeader?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.uploadClaimForm(countyId, file, organizationId);
  }

  @Get('counties/:countyId/claim-form/url')
  async countyFormUrl(@Param('countyId') countyId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.claimFormUrl(countyId, organizationId);
  }

  @Post('counties/:countyId/claim-form/delete')
  async removeCountyForm(@Param('countyId') countyId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.removeClaimForm(countyId, organizationId);
  }

  // ── Documents ─────────────────────────────────────────────────────────────

  /** Whether files can be stored at all, for the settings page and the panel. */
  @Get('storage/status')
  async storageStatus() {
    return { configured: this.storage.configured(), ...(await this.storage.ping()) };
  }

  /** The document checklist for one claim, with what is still missing. */
  @Get(':id/documents')
  async listDocuments(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.documents.list(id, organizationId);
  }

  /** Attach a file to one document kind. Replaces any file already on it. */
  @Post(':id/documents/:kind')
  @UseInterceptors(FileInterceptor('file', DOCUMENT_UPLOAD_OPTIONS))
  async uploadDocument(
    @Param('id') id: string,
    @Param('kind') kind: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { status?: string; note?: string },
    @Headers('authorization') authHeader?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.documents.upload(id, kind, file, body || {}, organizationId, userId);
  }

  /** Move a document's status without a file: ticked from paper. */
  @Patch(':id/documents/:kind')
  async setDocumentStatus(
    @Param('id') id: string,
    @Param('kind') kind: string,
    @Body() body: { status: string; note?: string | null; signedAt?: string | null },
    @Headers('authorization') authHeader?: string,
  ) {
    if (!body?.status) throw new BadRequestException('status is required');
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.documents.setStatus(id, kind, body, organizationId, userId);
  }

  /**
   * One of our standard documents for a claim, rendered from its template
   * for the print page. Records nothing until marked drafted from there.
   */
  @Get(':id/document-draft')
  async documentDraft(
    @Param('id') id: string,
    @Query('kind') kind?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    if (!kind) throw new BadRequestException('kind is required');
    const { organizationId, userId } = this.decodeToken(authHeader);
    const out = await this.templates.documentFor(id, kind, organizationId, userId);
    if (!out) throw new BadRequestException('Surplus lead not found');
    return out;
  }

  // ── Trace attempts ────────────────────────────────────────────────────────

  /** Log a search run by hand, so the free routes are on the record. */
  @Post(':id/trace-attempts')
  async addTraceAttempt(
    @Param('id') id: string,
    @Body()
    body: {
      channel: string;
      source?: string | null;
      result: string;
      summary?: string | null;
      cost?: number | null;
      heirId?: string | null;
      ranAt?: string | null;
    },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.addTraceAttempt(id, body || ({} as any), organizationId, userId);
  }

  @Post('trace-attempts/:attemptId/delete')
  async removeTraceAttempt(@Param('attemptId') attemptId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.removeTraceAttempt(attemptId, organizationId);
  }

  // ── References ────────────────────────────────────────────────────────────

  /** The reference library, with the recoveries counter. Optional county filter. */
  @Get('references')
  async listReferences(@Query('county') county?: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.listReferences(organizationId, county || null);
  }

  /** Create or update the reference for one paid claimant. */
  @Post(':id/reference')
  async saveReference(
    @Param('id') id: string,
    @Body() body: { consented?: boolean; story?: string | null; quote?: string | null; amountRecovered?: number | null },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.saveReference(id, body || {}, organizationId, userId);
  }

  // ── Disbursement ──────────────────────────────────────────────────────────

  /** Put the county clerk on the case as a contact row, from the county card. Returns the row either way. */
  @Post(':id/clerk-contact')
  async addClerkContact(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.addClerkContact(id, organizationId, userId);
  }

  @Get(':id/expenses')
  async listExpenses(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.listExpenses(id, organizationId);
  }

  @Post(':id/expenses')
  async addExpense(
    @Param('id') id: string,
    @Body() body: { kind: string; amount: number; incurredAt?: string | null; note?: string | null },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.addExpense(id, body || ({} as any), organizationId, userId);
  }

  @Post('expenses/:expenseId/delete')
  async removeExpense(@Param('expenseId') expenseId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.removeExpense(expenseId, organizationId);
  }

  /** The disbursement report for the print page: expenses, fee, both shares, the cap check. */
  @Get(':id/disbursement-report')
  async disbursementReport(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.disbursementReport(id, organizationId);
  }

  /**
   * The mobile notary packet for the print page: the instruction sheet as a
   * cover, then the documents for this appointment in signing order. The
   * assignment is withheld until retention is confirmed unless the whole
   * set is asked for.
   */
  @Get(':id/notary-packet')
  async notaryPacket(
    @Param('id') id: string,
    @Query('includeAll') includeAll?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const out = await this.templates.notaryPacket(id, { includeAll: includeAll === 'true' }, organizationId, userId);
    if (!out) throw new BadRequestException('Surplus lead not found');
    return out;
  }

  /** A five-minute link to the file itself. */
  @Get('documents/:docId/url')
  async documentUrl(@Param('docId') docId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.documents.signedUrl(docId, organizationId);
  }

  /** Detach the file and reset the checklist entry to outstanding. */
  @Post('documents/:docId/delete')
  async removeDocument(@Param('docId') docId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.documents.remove(docId, organizationId, userId);
  }

  /** Somebody asked the county for its surplus list today. */
  @Post('counties/:countyId/list-requested')
  async countyListRequested(@Param('countyId') countyId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.counties.markListRequested(countyId, organizationId);
  }

  /** The answers were just checked with the clerk. Resets the 180-day clock. */
  @Post('counties/:countyId/verified')
  async verifyCounty(@Param('countyId') countyId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.counties.markVerified(countyId, organizationId, userId);
  }

  /** Whether the credibility packet can be sent, and what is missing if not. */
  @Get('credibility/status')
  credibilityStatus() {
    return this.templates.credibilityReadiness();
  }

  /**
   * Send the credibility packet (website, Sunbiz filing, one-pager, callback
   * number) by text, email, or both, as Dig Deeper. To the claimant, or to
   * the person on the case named by `heirId` or by the number being texted.
   */
  @Post(':id/credibility')
  async sendCredibility(
    @Param('id') id: string,
    @Body() body: CredibilitySendInput,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.credibility.send(id, body || { channels: [] }, organizationId, userId);
  }

  /**
   * The scripts for one claimant, merge fields filled, plus the facts the
   * caller needs on screen. What the dialer shows during a surplus call.
   */
  @Get(':id/script')
  async script(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const out = await this.templates.scriptFor(id, organizationId, userId);
    if (!out) throw new BadRequestException('Surplus lead not found');
    return out;
  }

  /**
   * A fresh link to one county document.
   *
   * RealTDM hands out pre-signed S3 URLs that expire within the hour, so the
   * ledger stores the document id and the link is minted when somebody clicks
   * it. Duval links are durable and never come through here.
   */
  @Get('document-link')
  async documentLink(
    @Query('source') source?: string,
    @Query('docId') docId?: string,
    @Query('docType') docType?: string,
  ) {
    const adapter = source ? this.ingest.adapterFor(source) : undefined;
    if (!adapter?.resolveDocumentUrl) {
      throw new BadRequestException(`No document links for source "${source || ''}"`);
    }
    if (!docId) throw new BadRequestException('docId is required');
    const url = await adapter.resolveDocumentUrl({ docId, docType: docType || null });
    if (!url) throw new BadRequestException('The county did not return a link for that document');
    return { url };
  }

  /**
   * Run a county ingest now. `limit` caps the detail fetches, which is what a
   * discovery pass on a new county wants: pull ten cases, look at what came
   * back, and only then let the cron loose on the whole docket.
   */
  @Post('poll')
  async poll(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const source = body?.source || 'duval_taxdeed';
    if (!this.ingest.adapterFor(source)) {
      throw new BadRequestException(`Unknown surplus source "${source}"`);
    }
    if (this.ingest.isRunning(source)) {
      throw new BadRequestException('That county is already being pulled. Its result shows in the run log when it finishes.');
    }
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    return this.ingest.ingestCounty(source, {
      organizationId: organizationId || null,
      trigger: 'manual',
      limit,
      // Re-read notices and correct the addresses they produced. Off by
      // default: a notice read costs a vision call and its answer does not
      // change between polls. Asked for when the EXTRACTOR changed.
      reread: body?.reread === true,
      // Fetch every case in full rather than probing held ones for changes.
      // Off by default: the tiered refresh is what keeps a weekly county pull
      // a few hundred requests instead of a few thousand.
      full: body?.full === true,
      // Only these case numbers, eg to re-read a few notices after a fix.
      cases: Array.isArray(body?.cases) ? body.cases.map((c: unknown) => String(c)) : undefined,
    });
  }

  /**
   * Skip trace surplus claimants through BatchData.
   *
   * `limit` caps the number of ADDRESSES submitted, which is what costs credits,
   * not the number of leads touched: co-owners at one property share a single
   * submission because BatchData matches on address and ignores names.
   *
   * The cron polls run the address rung on the leads they create (see
   * SurplusPollService), never the Endato name rung. The card's button goes to
   * POST /surplus/:id/enformion-search instead of here. This call is for a
   * batch run by hand: a re-trace with `includeTraced`, a capped name-only
   * pass, or a board imported by hand.
   */
  @Post('skip-trace')
  async skipTrace(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    const nameSearchLimit = body?.nameSearchLimit == null ? undefined : Number(body.nameSearchLimit);
    if (nameSearchLimit != null && (!Number.isFinite(nameSearchLimit) || nameSearchLimit < 1)) {
      throw new BadRequestException('nameSearchLimit must be a positive number');
    }
    this.retiredVendors();
    return this.skiptrace.traceLeads({
      organizationId: organizationId || null,
      leadIds: Array.isArray(body?.leadIds) ? body.leadIds : undefined,
      limit,
      includeTraced: body?.includeTraced === true,
      // The name-first rung (Endato) runs on whatever the address rung could
      // not place. Off only when asked, since it is what reaches the owners who
      // left years ago.
      nameSearch: body?.nameSearch !== false,
      nameSearchLimit,
      // Off skips BatchData and sends every named claimant to the name rung,
      // for a board the address rung has already been over.
      addressSearch: body?.addressSearch !== false,
    });
  }

  /**
   * Re-ask Endato about claimants already traced, for the death record the
   * parser dropped before 2026-09-14. Only rows with a number and no death
   * check on them; one search per person, stamped whatever the answer.
   * `dryRun` returns how many searches a run would buy and spends nothing.
   */
  @Post('death-check')
  async deathCheck(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    this.retiredVendors();
    return this.skiptrace.recheckDeaths({
      organizationId: organizationId || null,
      county: typeof body?.county === 'string' && body.county ? body.county : undefined,
      limit,
      dryRun: body?.dryRun === true,
    });
  }

  /**
   * Look up the relatives of claimants already found dead, by Endato's own id
   * for each. Recovers the ids first where the relatives were filed without
   * them. `limit` caps the Endato calls; `dryRun` counts them.
   */
  @Post('relative-lookup')
  async relativeLookup(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    this.retiredVendors();
    return this.skiptrace.relativeBacklog({
      organizationId: organizationId || null,
      county: typeof body?.county === 'string' && body.county ? body.county : undefined,
      limit,
      dryRun: body?.dryRun === true,
    });
  }

  /**
   * Search Endato once for each claimant the county itself marked dead and
   * nobody ever searched, file their relatives, and look the top few up.
   * `limit` caps the name searches; `dryRun` counts them.
   */
  @Post('estate-relatives')
  async estateRelatives(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    this.retiredVendors();
    return this.skiptrace.estateRelatives({
      organizationId: organizationId || null,
      county: typeof body?.county === 'string' && body.county ? body.county : undefined,
      limit,
      dryRun: body?.dryRun === true,
    });
  }

  /**
   * Search for obituaries of estates with nobody reachable (no heir or
   * relative with a callable number), meeting the criteria and not yet
   * checked. `limit` caps the checks, each 30 to 60 cents; `dryRun` counts
   * them and estimates the cost.
   */
  @Post('obituary-search')
  async obituarySearch(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    return this.obituary.run({
      organizationId: organizationId || null,
      leadIds: Array.isArray(body?.leadIds) ? body.leadIds : undefined,
      county: typeof body?.county === 'string' && body.county ? body.county : undefined,
      limit,
      dryRun: body?.dryRun === true,
    });
  }

  /** The obituary search month to date against its budget. */
  @Get('obituary-usage')
  async obituaryUsage() {
    return this.obituary.usage();
  }

  /**
   * The notice reader (Claude vision on the scanned Notice of Surplus Funds)
   * month to date: reads, dollars, and whether SURPLUS_NOTICE_MONTHLY_BUDGET
   * has paused it. Same shape as obituary-usage.
   */
  @Get('notice-usage')
  async noticeUsage() {
    return this.notice.usage();
  }

  /**
   * EnformionGo (Endato) on one claimant, from the card's Skip trace button.
   * A living claimant gets the name search; one known to be dead gets the
   * estate search. Relatives of either are looked up in the same call. The
   * county pull never calls Endato, so this is the only way it runs on a lead.
   */
  @Post(':id/enformion-search')
  async enformionSearch(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    try {
      this.retiredVendors();
      return await this.skiptrace.enformionSearch({ leadId: id, organizationId: organizationId || null });
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
  }

  /** Endato month to date against its budget. */
  @Get('endato-usage')
  async endatoUsage() {
    return this.endato.usage();
  }

  // ── Social profiles: a third route when no phone or address is live ──────

  /**
   * Search for the public profiles of living claimants nobody can reach:
   * meeting the criteria, not yet searched, no callable number. `limit`
   * caps the checks, each 30 to 60 cents; `dryRun` counts them.
   */
  @Post('social-search')
  async socialSearch(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    return this.social.run({
      organizationId: organizationId || null,
      leadIds: Array.isArray(body?.leadIds) ? body.leadIds : undefined,
      county: typeof body?.county === 'string' && body.county ? body.county : undefined,
      limit,
      dryRun: body?.dryRun === true,
    });
  }

  /** The social profile search month to date against its budget. */
  @Get('social-usage')
  async socialUsage() {
    return this.social.usage();
  }

  /** Every profile on the claim: the claimant's and the people around them. */
  @Get(':id/social')
  async listSocial(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return { profiles: await this.social.list(id, organizationId) };
  }

  /** A profile somebody found by hand. Confirmed on arrival. */
  @Post(':id/social')
  async addSocial(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.social.add(id, body || {}, organizationId, userId);
  }

  /** Search for one person's profiles from the card: the claimant, or `heirId`. */
  @Post(':id/social/find')
  async findSocial(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.social.findFor(id, { heirId: body?.heirId || null, organizationId, userId });
  }

  /** Confirm or reject a candidate, or reopen one. */
  @Patch('social/:profileId')
  async setSocialStatus(
    @Param('profileId') profileId: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.social.setStatus(profileId, String(body?.status || ''), organizationId, userId);
  }

  /** A message went out through the profile, from the platform's own app. Logged as a touch. */
  @Post('social/:profileId/messaged')
  async socialMessaged(
    @Param('profileId') profileId: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.social.messaged(profileId, body?.note || null, organizationId, userId);
  }

  @Post('social/:profileId/delete')
  async removeSocial(@Param('profileId') profileId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.social.remove(profileId, organizationId);
  }

  // ─── Heirs of a deceased claimant ─────────────────────────────────────────

  /** Confirm or reject a possible obituary match from the card. */
  @Post(':id/obituary')
  async resolveObituary(
    @Param('id') id: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    const answer = body?.answer;
    if (answer !== 'confirm' && answer !== 'reject') {
      throw new BadRequestException('answer must be confirm or reject');
    }
    try {
      return await this.obituary.resolve(id, organizationId || null, answer);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
  }

  /** Heirs on file for a claimant, living first. */
  @Get(':id/heirs')
  async listHeirs(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return { heirs: await this.heirs.list(id, organizationId), claimant: await this.heirs.claimantOf(id, organizationId) };
  }

  /**
   * A number reaches somebody other than the row it sits on: the son's cell
   * filed under the father. Move it to the right person (or a new one), and
   * re-file the texts and calls already on it under them.
   * Body: { number, to: { claimant: true } | { heirId } | { newPerson: { name, role?, relationship? } } }
   */
  @Post(':id/numbers/reassign')
  async reassignNumber(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const to = body?.to;
    if (!to || typeof to !== 'object' || !(to.claimant === true || typeof to.heirId === 'string' || to.newPerson)) {
      throw new BadRequestException('Say who the number reaches: the claimant, a person on the case, or a new person.');
    }
    return this.numbers.reassign({
      leadId: id,
      number: String(body?.number || ''),
      to,
      userId: userId || null,
      organizationId: organizationId || null,
    });
  }

  /**
   * Read an uploaded probate filing and return the heirs for confirmation.
   *
   * Deliberately does NOT save. The one judgement a document cannot make for
   * itself is whether this case belongs to this claimant, so a person confirms
   * before anything is written: a wrong heir is a stranger being told they have
   * money coming.
   */
  @Post(':id/heirs/read-filing')
  @UseInterceptors(FileInterceptor('file', PDF_UPLOAD_OPTIONS))
  async readFiling(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Headers('authorization') authHeader?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId } = this.decodeToken(authHeader);
    try {
      return await this.heirs.preview(id, file.buffer, file.originalname, organizationId);
    } catch (e: any) {
      // Surface the reason. This is somebody waiting on an upload they just
      // made, not a background job that can fall back to something else.
      throw new BadRequestException(e?.message || 'That filing could not be read.');
    }
  }

  /** Save the confirmed heirs onto the claimant. */
  @Post(':id/heirs')
  async saveHeirs(
    @Param('id') id: string,
    @Body() body: { heirs: any[]; caseNumber?: string; sourceDocument?: string },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    if (!Array.isArray(body?.heirs) || !body.heirs.length) {
      throw new BadRequestException('No heirs to save');
    }
    const saved = await this.heirs.save(
      id,
      body.heirs,
      { caseNumber: body.caseNumber, sourceDocument: body.sourceDocument, userId },
      organizationId,
    );
    return { ...saved, heirs: await this.heirs.list(id, organizationId) };
  }

  /** One person added by hand: a missed heir, or somebody who may know where the claimant is. */
  @Post(':id/heirs/add')
  async addHeir(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.heirs.add(id, body || {}, organizationId, userId);
  }

  @Patch('heirs/:heirId')
  async updateHeir(
    @Param('heirId') heirId: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.heirs.update(heirId, body, organizationId, userId);
  }

  @Post('heirs/:heirId/delete')
  async deleteHeir(
    @Param('heirId') heirId: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.heirs.remove(heirId, organizationId);
  }

  /**
   * Skip trace heirs at their own addresses from the filing.
   *
   * Separate from the claimant trace because the target is better: an address
   * off a recent probate petition beats one off a notice the clerk's own mail
   * came back from. A deceased heir is refused rather than submitted.
   */
  @Post('heirs/skip-trace')
  async skipTraceHeirs(
    @Body() body: { heirIds?: string[]; limit?: number; includeTraced?: boolean },
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    const limit = body?.limit == null ? undefined : Number(body.limit);
    if (limit != null && (!Number.isFinite(limit) || limit < 1)) {
      throw new BadRequestException('limit must be a positive number');
    }
    this.retiredVendors();
    return this.skiptrace.traceHeirs({
      organizationId,
      heirIds: Array.isArray(body?.heirIds) ? body.heirIds : undefined,
      limit,
      includeTraced: body?.includeTraced === true,
    });
  }

  /**
   * IDI batch skip trace. Export builds the upload file in IDI's Batch
   * Template from the chosen claimants and saves it as a numbered batch; the
   * results come back over SFTP and are previewed, then applied against that
   * batch. Nothing is written by the preview.
   */
  /**
   * The Monday click: everybody in the Send to IDI queue who is inside the
   * trace window and not already in a batch awaiting results, as one batch.
   * Body: { county? }
   */
  @Post('idi/export-ready')
  async idiExportReady(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.idi.exportReady({
      organizationId: organizationId || null,
      county: typeof body?.county === 'string' && body.county ? body.county : null,
      // The board's A Tier / B Tier filter, so the batch can be one tier.
      rating: typeof body?.rating === 'string' && /^(A|B|none)$/i.test(body.rating) ? body.rating : null,
      userId: userId || null,
    });
  }

  @Post('idi/export')
  async idiExport(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const leadIds = Array.isArray(body?.leadIds) ? body.leadIds.filter((x: any) => typeof x === 'string') : [];
    if (!leadIds.length) throw new BadRequestException('Select at least one claimant to export.');
    return this.idi.exportBatch({ organizationId: organizationId || null, leadIds, userId: userId || null });
  }

  /**
   * The outreach list: every person on a batch, a queue (Call now by
   * default) or the claims with a letter due, with what has been tried.
   * ?batch=<id> | ?queue=<queue> | ?letters=1
   */
  @Get('outreach')
  async outreachList(
    @Query('batch') batch?: string,
    @Query('queue') queue?: string,
    @Query('letters') letters?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.outreach.list({ batchId: batch || null, queue: queue || null, letters: letters === '1' || letters === 'true' }, organizationId || null);
  }

  /** Mark a person on the outreach list: { heirId, kind: called|texted|emailed|note|done, note }. */
  @Post(':id/touches')
  async addTouch(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.outreach.addTouch(id, body || {}, organizationId || null, userId || null);
  }

  /** Take "done" off a person: ?heir=<id>, or none for the claimant. */
  @Delete(':id/touches/done')
  async clearDone(@Param('id') id: string, @Query('heir') heir?: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.outreach.clearDone(id, heir || null, organizationId || null);
  }

  /** Saved IDI batches, newest first, and one batch row by row. */
  @Get('batches')
  async batches(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.idi.listBatches(organizationId || null);
  }

  @Get('batches/:batchId')
  async batch(@Param('batchId') batchId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const found = await this.idi.getBatch(batchId, organizationId || null);
    if (!found) throw new NotFoundException('That batch was not found.');
    return found;
  }

  /**
   * The A Tier / B Tier ratings file: read it and say what each row would
   * do, writing nothing. Rating, County and Case number columns, the shape of
   * the docket review sheets.
   */
  @Post('ratings/import/parse')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async ratingsParse(@UploadedFile() file: Express.Multer.File, @Headers('authorization') authHeader?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId } = this.decodeToken(authHeader);
    return this.ratings.preview(file.buffer, organizationId || null);
  }

  /** Apply a ratings file: every claimant row on each matched case takes its rating. */
  @Post('ratings/import')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async ratingsImport(@UploadedFile() file: Express.Multer.File, @Headers('authorization') authHeader?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.ratings.apply(file.buffer, organizationId || null, userId || null);
  }

  /** Rate one case by hand, or clear it: { rating: 'A' | 'B' | null, reason? }. */
  @Post(':id/rating')
  async setRating(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.ratings.setForLead(id, body || {}, organizationId || null, userId || null);
  }

  @Post('idi/import/parse')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async idiImportParse(@UploadedFile() file: Express.Multer.File, @Headers('authorization') authHeader?: string) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId } = this.decodeToken(authHeader);
    try {
      return await this.idi.previewImport(file.buffer, { organizationId: organizationId || null, fileName: file.originalname });
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'That file could not be read.');
    }
  }

  @Post('idi/import')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async idiImport(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId, userId } = this.decodeToken(authHeader);
    let assignments: Record<string, string | null> | undefined;
    if (body?.assignments) {
      try {
        assignments = typeof body.assignments === 'string' ? JSON.parse(body.assignments) : body.assignments;
      } catch {
        throw new BadRequestException('assignments must be JSON: { "rowIndex": "leadId" | null }');
      }
    }
    try {
      return await this.idi.applyImport(file.buffer, {
        organizationId: organizationId || null,
        fileName: file.originalname,
        assignments,
        userId: userId || null,
      });
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'That file could not be imported.');
    }
  }

  @Post('import/parse')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async importParse(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded');
    return this.importService.parseUpload(file.buffer);
  }

  @Post('import')
  @UseInterceptors(FileInterceptor('file', IMPORT_UPLOAD_OPTIONS))
  async import(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { organizationId } = this.decodeToken(authHeader);
    return this.importService.executeImport(file.buffer, {
      organizationId: organizationId || null,
      importBatch: body.importBatch || file.originalname,
      dryRun: body.dryRun === true || body.dryRun === 'true',
      // Optional: names the county for a file that does not carry one.
      county: body.county || undefined,
    });
  }

  @Post()
  async create(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    if (!body?.claimant) throw new BadRequestException('claimant is required');
    const res = await this.surplus.createSurplusLead(body, { organizationId });
    if (!res.created) throw new BadRequestException(res.reason || 'Lead was not created');
    return this.surplus.get(res.leadId!, organizationId);
  }

  /**
   * The Work today session: the rifle list in the course's order with every
   * number to dial, the next candidates, and today's calls against the
   * target. ?size=25&county=
   */
  @Get('session')
  async workSession(
    @Query('size') size?: string,
    @Query('county') county?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.session.session({ organizationId: organizationId || null, size: size ? Number(size) : null, county: county || null });
  }

  /** Add to and take off the rifle list. Body: { add?: ids, remove?: ids } */
  @Post('rifle')
  async setRifle(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.session.setRifle({
      organizationId: organizationId || null,
      add: Array.isArray(body?.add) ? body.add : [],
      remove: Array.isArray(body?.remove) ? body.remove : [],
    });
  }

  /**
   * The print run: every letter due, rendered, claimant first then the
   * relatives, the claimant's text rotating by letter number. Records
   * nothing. ?county=&max=60
   */
  @Get('print-run')
  async printRunBuild(
    @Query('county') county?: string,
    @Query('max') max?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.printRun.build({
      organizationId: organizationId || null,
      county: county || null,
      max: max ? Number(max) : null,
      userId: userId || null,
    });
  }

  /**
   * Every letter due, unrendered, with what the chooser filters on (rating,
   * claimant or relative, letter number, mail type, net, cutoff). Records
   * nothing. ?county=
   */
  @Get('print-run/plan')
  async printRunPlan(@Query('county') county?: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.printRun.plan({ organizationId: organizationId || null, county: county || null });
  }

  /**
   * Render the letters the team picked. Anything no longer due is left out
   * and listed. Records nothing.
   * Body: { items: [{ leadId, heirId? }], county? }
   */
  @Post('print-run/render')
  async printRunRender(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.printRun.render(body || {}, organizationId || null, userId || null);
  }

  /**
   * The run went out: one click records every envelope with its template
   * version and logs the postage on each claim.
   * Body: { items: [{ leadId, heirId?, kind, version?, recipientName?, address?, mailType?, trackingNumber?, letterNumber? }], postage?: { standard, priority, fedex }, mailedAt?, note? }
   */
  /** Whether Send through Lob is on, test or live, and how much of the month is left. */
  @Get('print-run/lob')
  async printRunLob(@Headers('authorization') authHeader?: string) {
    this.decodeToken(authHeader);
    return this.printRun.lobState();
  }

  /**
   * Send the picked letters through Lob. A test key makes proof PDFs and
   * records nothing; a live key mails and records each letter as mailed.
   * Body: { items: [{ leadId, heirId? }], county? }
   */
  @Post('print-run/lob')
  async printRunSendLob(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.printRun.sendViaLob(body || {}, organizationId || null, userId || null);
  }

  @Post('print-run/mailed')
  async printRunMailed(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.printRun.mailed(body || {}, organizationId || null, userId || null);
  }

  /**
   * The weekly prune: the four kinds of case the course says to stop working,
   * each with its one action. Reads the board's own rows; writes nothing.
   */
  @Get('prune')
  async pruneList(@Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.prune.list(organizationId || null);
  }

  /** Pause several cases with one reason and one revisit date. Body: { ids, reason, until? } */
  @Post('bulk-hold')
  async bulkHold(@Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const ids = Array.isArray(body?.ids) ? body.ids.filter((x: any) => typeof x === 'string') : [];
    return this.prune.bulkHold(ids, { reason: body?.reason, until: body?.until || null }, organizationId || null, userId || null);
  }

  @Post('bulk-delete')
  async bulkDelete(@Body() body: { ids: string[] }, @Headers('authorization') authHeader?: string) {
    if (!Array.isArray(body?.ids) || body.ids.length === 0) {
      throw new BadRequestException('No lead ids provided');
    }
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.bulkDelete(body.ids, organizationId);
  }

  /**
   * A letter went out. One id from the panel or a rack of them from the board;
   * the date defaults to today and the address to where the clerk wrote to
   * each claimant.
   */
  @Post('letter-mailed')
  async letterMailed(
    @Body()
    body: {
      ids: string[];
      mailedAt?: string | null;
      address?: string | null;
      note?: string | null;
      mailType?: string | null;
      trackingNumber?: string | null;
      templateKind?: string | null;
      templateVersion?: number | null;
      recipientName?: string | null;
      heirId?: string | null;
    },
    @Headers('authorization') authHeader?: string,
  ) {
    if (!Array.isArray(body?.ids) || body.ids.length === 0) {
      throw new BadRequestException('No lead ids provided');
    }
    const { userId, organizationId } = this.decodeToken(authHeader);
    const { ids, ...opts } = body;
    return this.surplus.markLetterMailed(ids, opts, userId, organizationId);
  }

  /**
   * The Letter sent checkbox on the panel header: { sent: boolean }. Ticking
   * records a letter dated today and logs a Lettered touch; unticking clears
   * the date and logs that, keeping the letter history.
   */
  @Post(':id/letter-sent')
  async letterSent(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.setLetterSent(id, body?.sent !== false, organizationId || null, userId || null);
  }

  /**
   * Put a file on hold or release it: { on: boolean, reason?: string, until?: "2027-04-29" }.
   * A reason is required to hold. A revisit date makes it a pause, ended by the daily cadence.
   */
  @Post(':id/hold')
  async hold(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.setHold(
      id,
      { on: body?.on !== false, reason: body?.reason, until: body?.until || null },
      organizationId,
      userId,
    );
  }

  /** Who on the team owns the case: { userId } or { userId: null } to clear. */
  @Post(':id/owner')
  async owner(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.setOwner(id, body?.userId || null, organizationId || null, userId || null);
  }

  /** The next action: { title, dueDate, userId?, taskId? }. A taskId rewrites that follow-up in place. */
  @Post(':id/next-action')
  async nextAction(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.setNextAction(id, body || {}, organizationId || null, userId || null);
  }

  /** An envelope came back undeliverable, or undo that: { returned: boolean }. */
  @Post('letters/:letterId/returned')
  async letterReturned(
    @Param('letterId') letterId: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.markLetterReturned(letterId, body?.returned !== false, organizationId, userId);
  }

  /** Take one envelope out of the history. Re-caches the latest for the queue. */
  @Post('letters/:letterId/delete')
  async removeLetter(@Param('letterId') letterId: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    return this.surplus.removeLetter(letterId, organizationId);
  }

  /**
   * A letter for one claimant or heir, rendered from the template of that
   * kind, ready for the print view. Nothing is recorded until the person
   * says it was mailed.
   */
  @Get(':id/letter')
  async letter(
    @Param('id') id: string,
    @Query('kind') kind?: string,
    @Query('heirId') heirId?: string,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const out = await this.templates.letterFor(id, kind || 'letter_claimant', heirId || null, organizationId, userId);
    if (!out) throw new BadRequestException('Surplus lead not found');
    return out;
  }

  /**
   * Send this one letter through Lob, to the claimant or a person on the
   * case. A test key makes a proof PDF and records nothing; a live key mails
   * it and records it as mailed.
   * Body: { kind, heirId?, mailType? }
   */
  @Post(':id/letter/lob')
  async letterViaLob(@Param('id') id: string, @Body() body: any, @Headers('authorization') authHeader?: string) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.printRun.sendOneViaLob(id, body || {}, organizationId || null, userId || null);
  }

  /**
   * Bulk stage change, including marking dead. The board can select a rack of
   * properties and clear them in one call.
   */
  @Post('bulk-stage')
  async bulkStage(
    @Body() body: { ids: string[]; stage: string; deadReason?: string | null; deadNote?: string | null; deadOverride?: boolean | null },
    @Headers('authorization') authHeader?: string,
  ) {
    if (!Array.isArray(body?.ids) || body.ids.length === 0) {
      throw new BadRequestException('No lead ids provided');
    }
    if (!body?.stage) throw new BadRequestException('stage is required');
    const { organizationId, userId } = this.decodeToken(authHeader);
    return this.surplus.bulkStage(body.ids, body.stage, organizationId, userId, {
      reason: body.deadReason,
      note: body.deadNote,
      override: !!body.deadOverride,
    });
  }

  @Get(':id')
  async get(@Param('id') id: string, @Headers('authorization') authHeader?: string) {
    const { organizationId } = this.decodeToken(authHeader);
    const row = await this.surplus.get(id, organizationId);
    if (!row) throw new BadRequestException('Surplus lead not found');
    return row;
  }

  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Body() body: any,
    @Headers('authorization') authHeader?: string,
  ) {
    const { organizationId, userId } = this.decodeToken(authHeader);
    const updated = await this.surplus.update(id, body, organizationId, userId);
    if (!updated) throw new BadRequestException('Surplus lead not found');
    return updated;
  }
}

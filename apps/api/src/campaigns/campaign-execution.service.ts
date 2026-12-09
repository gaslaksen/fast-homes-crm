import {
  Injectable,
  Logger,
  OnModuleInit,
  Inject,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import * as os from 'os';
import { SendHoursService } from '../send-hours/send-hours.service';
import { effectiveWindow, isAllowed, sendTimeFor, spreadMinutes } from '../send-hours/send-hours.util';
import { PrismaService } from '../prisma/prisma.service';
import { MessagesService } from '../messages/messages.service';
import { LeadsService } from '../leads/leads.service';
import {
  MailerService,
  describeMailgunError,
  isMailgunRateLimit,
  parseMailgunRetryAfter,
} from '../mailer/mailer.service';
import { brandForLeadSource, businessNameForLead } from '../common/company.constants';
import { BrandsService } from '../companies/brands.service';
import { splitOwnerName } from '../foreclosures/foreclosure-scoring.util';
import { DisclosureHoldException } from '../surplus/surplus-disclosure.util';
import { OUTREACH_CASE_SELECT, outreachCriteria } from '../surplus/surplus-outreach-gate.util';
import { stepWordingFor } from './campaign-wording.util';
import { SendRefusedError } from '../messages/send-guard';
import {
  HEIR_CONTACT_SELECT,
  LEAD_EMAILS_SELECT,
  campaignEmailFor,
  heirBlockedReason,
  heirEmails,
  heirTextNumber,
  knownEmails,
} from './campaign-recipient';

// Instance tag for distinguishing Railway replicas in logs.
const INSTANCE_TAG = `${os.hostname()}/${process.pid}`;

// Max times we retry the same step before giving up and pausing the enrollment.
const MAX_STEP_ATTEMPTS = 5;

/** What the sender loads with each enrollment, for the cron and for Send now. */
export const ENROLLMENT_INCLUDE = {
  campaign: { include: { steps: { orderBy: { stepOrder: 'asc' as const } } } },
  lead: true,
  // role picks the wording: a relative gets the step's relative version.
  heir: { select: { id: true, name: true, role: true } },
};

// How long a failed send waits before the next try. It must give the row a
// NEW nextSendAt: putting back the old one let the second API replica, which
// read the row in the same tick, claim it again and send three more copies.
export const RETRY_BACKOFF_MS = 15 * 60 * 1000;

// How often a lead with automated sends stopped is looked at again.
const SENDS_HELD_RECHECK_MS = 60 * 60 * 1000;

// Outbound email ceilings, across every campaign and sender, because Mailgun's
// limits are per domain and everything we send shares one.
//
// The observed limits on a domain whose account is on probation are 100
// requests a DAY plus a short-window recipient limit around 26. Both defaults
// sit under those with room for the sends that never reach the Email table and
// so cannot be counted here: the daily brief, password resets, deal packages.
//
// These are a courtesy pre-check, not the real defence. Mailgun counts
// requests rather than delivered mail, so a failed send costs quota too and no
// local count can track it exactly. The authority is Mailgun's own "try again
// after", honoured in sendWithRetry. Raise both with EMAIL_DAILY_LIMIT /
// EMAIL_HOURLY_LIMIT once the account is off probation.
const DEFAULT_EMAIL_DAILY_LIMIT = 90;
const DEFAULT_EMAIL_HOURLY_LIMIT = 20;

type StepOutcome =
  | { kind: 'SENT'; externalId?: string }
  // A send that was attempted and failed. Burns one of MAX_STEP_ATTEMPTS.
  | { kind: 'RETRY'; reason: string }
  // A send deliberately not attempted yet, because sending now would break a
  // rate limit. Distinct from RETRY on purpose: nothing failed, so it must not
  // count against the attempt budget. Treating throttling as failure is how a
  // lead ends up permanently PAUSED for the sin of being 81st in the hour.
  | { kind: 'DEFERRED'; reason: string; retryAt: Date }
  | { kind: 'SKIPPED'; reason: string }
  // The recipient cannot be reached on this channel at all (region not
  // enabled, opted out at the carrier, a flagged number). Every later step
  // would fail the same way, so the enrollment pauses at once with one
  // FAILED log row, instead of 15 attempts and a FAILED text for each.
  | { kind: 'STOPPED'; reason: string }
  // The surplus outreach rules end this enrollment (past a year, closed, the
  // claimant dead, an opt-out). Paused with the rule's sentence, no log row.
  | { kind: 'RULED_OUT'; reason: string };

interface LeadForTemplate {
  sellerFirstName?: string | null;
  sellerLastName?: string | null;
  propertyAddress?: string | null;
  propertyCity?: string | null;
  propertyState?: string | null;
  askingPrice?: number | null;
  arv?: number | null;
  sellerEmail?: string | null;
  /** Decides the brand, and so {{companyName}}. */
  source?: string | null;
}

/**
 * Who the message is addressed to when it is not the claimant: a person on a
 * surplus case. {{firstName}} and {{lastName}} become theirs, and
 * {{claimantName}} stays the claimant's, so a step written for relatives can
 * say who it is trying to reach.
 */
interface TemplateRecipient {
  name: string;
}

// Default campaign templates removed — campaigns are now created and managed
// entirely through the UI. The old hardcoded "Gentle Follow-Up", "Urgency Builder",
// and "Empathetic Long Game" templates were auto-enrolling leads and sending
// messages that conflicted with the AI CAMP system.

@Injectable()
export class CampaignExecutionService implements OnModuleInit {
  private readonly logger = new Logger(CampaignExecutionService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    @Inject(forwardRef(() => MessagesService))
    private messagesService: MessagesService,
    @Inject(forwardRef(() => LeadsService))
    private leadsService: LeadsService,
    private mailerService: MailerService,
    /**
     * Recipient-local send hours. Optional only so specs can build the
     * service bare (their clocks would otherwise depend on the time of day
     * the suite runs); the module is global, so Nest always injects it.
     */
    private sendHours?: SendHoursService,
    /** Which company a lead sends as. Optional only so specs can build the service bare. */
    @Optional() private brands?: BrandsService,
  ) {}

  /**
   * When a send planned for `at` may go: inside 9 AM to 8 PM in every zone
   * the recipient may be in, narrowed by the step's own window. Sends moved
   * out of the night are spread across the first hour by enrollment id.
   */
  async planSendAt(
    enrollment: { id: string; leadId: string; heirId?: string | null },
    step: { sendWindowStart?: string | null; sendWindowEnd?: string | null },
    at: Date,
  ): Promise<Date> {
    if (!this.sendHours) return at;
    return this.sendHours.sendTime(
      { leadId: enrollment.leadId, heirId: enrollment.heirId ?? null },
      at,
      effectiveWindow(step.sendWindowStart, step.sendWindowEnd),
      enrollment.id,
    );
  }

  async onModuleInit() {
    // Old seed campaign deactivation removed — enrollment is now controlled
    // per-campaign via enrollmentMode ('manual' | 'auto').
  }

  // Run every 5 minutes
  @Cron('*/5 * * * *')
  async processScheduledMessages() {
    const now = new Date();
    // A fresh run looks the email ceiling up again.
    this.emailThrottleCache = null;
    const enrollments = await this.prisma.campaignEnrollment.findMany({
      where: {
        status: 'ACTIVE',
        nextSendAt: { lte: now },
        // A campaign toggled off stops sending. Without this the Active/Paused
        // control on the campaign page changed a flag and nothing else, so the
        // one obvious way to halt a campaign that is misfiring did not halt it.
        // Enrollments keep their nextSendAt and resume when it is switched back
        // on, so toggling off is a hold, not a cancellation.
        campaign: { isActive: true },
        // Stop all automated sends on the lead: the row keeps its place and
        // goes when the switch is turned off.
        lead: { sendsHeldAt: null },
      },
      include: ENROLLMENT_INCLUDE,
      // Longest overdue first. Unordered, the same 50 rows could come back
      // run after run while rows due since the morning waited behind them.
      orderBy: [{ nextSendAt: 'asc' }, { id: 'asc' }],
      take: 50, // cap per run
    });

    if (enrollments.length > 0) {
      this.logger.log(`⏰ Processing ${enrollments.length} scheduled campaign message(s)`);
    }

    for (const enrollment of enrollments) {
      await this.processOne(enrollment);
    }
  }

  /**
   * Send now, from the row's button: run this one enrollment's current step
   * straight away instead of waiting for the cron. It goes through every
   * check a scheduled send does (send hours, the email limits, opt-outs, a
   * file on hold), so a row that cannot go yet comes back with its reason.
   * The caller has already made it ACTIVE and due now.
   */
  async runNow(enrollmentId: string): Promise<void> {
    this.emailThrottleCache = null;
    const enrollment = await this.prisma.campaignEnrollment.findUnique({
      where: { id: enrollmentId },
      include: ENROLLMENT_INCLUDE,
    });
    if (!enrollment || enrollment.status !== 'ACTIVE' || !enrollment.nextSendAt) return;
    await this.processOne(enrollment);
  }

  /** Claim one due enrollment and run its step. False when it was not run. */
  private async processOne(enrollment: any): Promise<boolean> {
    // A Dead lead gets no more drips. A surplus case the county paid out, or
    // a claimant who said no, used to keep receiving "we may have found
    // money that belongs to you" until the sequence ran out.
    if (enrollment.lead?.status === 'DEAD') {
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { status: 'REMOVED', nextSendAt: null, waitReason: 'Removed: the lead is Dead' },
      });
      this.logger.log(`Enrollment ${enrollment.id} removed: lead ${enrollment.leadId} is Dead`);
      return false;
    }

    // Optimistic lock: atomically claim this enrollment to prevent
    // duplicate sends when Railway runs multiple instances during deploy.
    // The claim sets nextSendAt to null; executeStep is responsible for
    // restoring it on RETRY outcomes or advancing it on SENT/SKIPPED.
    const claimed = await this.prisma.campaignEnrollment.updateMany({
      where: {
        id: enrollment.id,
        nextSendAt: enrollment.nextSendAt, // only if unchanged since our query
      },
      data: { nextSendAt: null },
    });
    if (claimed.count === 0) {
      // Benign: another Railway replica already picked this up. Kept at
      // debug level so it doesn't flood prod logs.
      this.logger.debug(
        `[${INSTANCE_TAG}] Enrollment ${enrollment.id} already claimed by another instance, skipping`,
      );
      return false;
    }

    try {
      await this.executeStep(enrollment);
    } catch (err) {
      // Put the row back for a later run on unexpected failure. A new time,
      // never the one it had: see RETRY_BACKOFF_MS.
      try {
        await this.prisma.campaignEnrollment.update({
          where: { id: enrollment.id },
          data: {
            nextSendAt: new Date(Date.now() + RETRY_BACKOFF_MS),
            waitReason: `Last try hit an error: ${String(err?.message || err).slice(0, 300)}`,
          },
        });
      } catch (restoreErr) {
        this.logger.error(
          `Failed to restore nextSendAt for enrollment ${enrollment.id}: ${restoreErr.message}`,
          restoreErr.stack,
        );
      }
      this.logger.error(
        `Failed to execute step for enrollment ${enrollment.id}: ${err.message}`,
        err.stack,
      );
    }
    return true;
  }

  // Stale lead auto-enrollment removed — was auto-enrolling leads in hardcoded
  // seed campaigns. Campaign enrollment is now manual (via UI) or triggered on
  // first inbound reply (via handleInboundMessage).

  async executeStep(enrollment: any) {
    const { campaign, lead } = enrollment;
    const steps: any[] = campaign.steps;

    // Find the current step (by stepOrder = currentStepOrder + 1, since we use 1-indexed stepOrder)
    const currentStep = steps.find((s: any) => s.stepOrder === enrollment.currentStepOrder + 1);

    if (!currentStep) {
      // No more steps: mark complete.
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { status: 'COMPLETED', completedAt: new Date(), nextSendAt: null },
      });
      return;
    }

    if (!currentStep.isActive) {
      // A step switched off in the builder is passed over, not the end of the
      // campaign. It used to mark everyone who reached it COMPLETED, so turning
      // off one message in the middle silently cancelled every later one.
      await this.skipInactiveStep(enrollment, steps, currentStep);
      return;
    }

    // Load org once so merge fields resolve to the real company name
    // instead of the hardcoded "Fast Homes" default.
    const org = lead.organizationId
      ? await this.prisma.organization.findUnique({
          where: { id: lead.organizationId },
          select: { name: true },
        })
      : null;

    const recipient: TemplateRecipient | null = enrollment.heir ?? null;
    // A relative gets the step's relative version. A step without one is
    // skipped for them: claimant wording ("your funds", "you may be owed")
    // reads wrong to a cousin and is what the hold exists to stop.
    const wording = stepWordingFor(currentStep, enrollment.heir?.role ?? null);
    let renderedBody: string;
    let outcome: StepOutcome;
    if (wording.skip) {
      renderedBody = wording.skip;
      outcome = { kind: 'SKIPPED', reason: 'no relative version of this step' };
    } else {
      const businessName = this.brands ? await this.brands.businessNameForLead(lead, org?.name) : undefined;
      renderedBody = this.renderTemplate(wording.body, lead, org, recipient, businessName);
      const renderedSubject = wording.subject
        ? this.renderTemplate(wording.subject, lead, org, recipient, businessName)
        : undefined;

      // Run the channel-specific send. This returns a StepOutcome and does NOT
      // touch the enrollment or log rows; that's the caller's responsibility
      // so outcomes and side effects stay in one place.
      outcome = await this.dispatch(
        enrollment,
        lead,
        currentStep,
        renderedBody,
        renderedSubject,
      );
    }

    if (outcome.kind === 'RETRY') {
      // Transient failure: count prior FAILED attempts for this step; pause
      // the enrollment if we've already retried too many times, otherwise
      // restore nextSendAt so the next cron run picks it up again.
      // Only tries since the last Send now, Retry or Resume count, so a row
      // brought back after five failures is not paused again on the next one.
      const priorFailures = await this.prisma.campaignMessageLog.count({
        where: {
          enrollmentId: enrollment.id,
          stepId: currentStep.id,
          status: 'FAILED',
          ...(enrollment.attemptsFrom ? { sentAt: { gte: new Date(enrollment.attemptsFrom) } } : {}),
        },
      });

      await this.prisma.campaignMessageLog.create({
        data: {
          enrollmentId: enrollment.id,
          stepId: currentStep.id,
          channel: currentStep.channel,
          messageBody: renderedBody,
          status: 'FAILED',
        },
      });

      if (priorFailures + 1 >= MAX_STEP_ATTEMPTS) {
        this.logger.error(
          `Enrollment ${enrollment.id} step ${currentStep.stepOrder} failed ${priorFailures + 1} times — pausing enrollment. Last reason: ${outcome.reason}`,
        );
        await this.prisma.campaignEnrollment.update({
          where: { id: enrollment.id },
          data: {
            status: 'PAUSED',
            nextSendAt: null,
            waitReason: `Paused after ${priorFailures + 1} failed tries: ${outcome.reason}`.slice(0, 500),
          },
        });
        return;
      }

      // Retry the same step later, at a new time so no other replica that
      // read the row this tick can claim it again.
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: {
          nextSendAt: new Date(Date.now() + RETRY_BACKOFF_MS),
          waitReason: `Last try failed (${priorFailures + 1} of ${MAX_STEP_ATTEMPTS}): ${outcome.reason}`.slice(0, 500),
        },
      });
      this.logger.warn(
        `Enrollment ${enrollment.id} step ${currentStep.stepOrder} will retry (attempt ${priorFailures + 2}/${MAX_STEP_ATTEMPTS}): ${outcome.reason}`,
      );
      return;
    }

    if (outcome.kind === 'RULED_OUT') {
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: {
          status: 'PAUSED',
          nextSendAt: null,
          waitReason: `Stopped by the outreach rules: ${outcome.reason}`.slice(0, 500),
        },
      });
      this.logger.warn(`Enrollment ${enrollment.id} step ${currentStep.stepOrder} stopped by the outreach rules: ${outcome.reason}`);
      return;
    }

    if (outcome.kind === 'STOPPED') {
      await this.prisma.campaignMessageLog.create({
        data: {
          enrollmentId: enrollment.id,
          stepId: currentStep.id,
          channel: currentStep.channel,
          messageBody: renderedBody,
          status: 'FAILED',
        },
      });
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: {
          status: 'PAUSED',
          nextSendAt: null,
          waitReason: `Paused, cannot reach this person: ${outcome.reason}`.slice(0, 500),
        },
      });
      this.logger.warn(
        `Enrollment ${enrollment.id} step ${currentStep.stepOrder} paused, recipient cannot be reached: ${outcome.reason}`,
      );
      return;
    }

    if (outcome.kind === 'DEFERRED') {
      // Rate limited before we tried. Push the send out to when capacity frees
      // and leave the attempt budget, the step and the logs untouched, so the
      // lead is exactly where it was, just later.
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { nextSendAt: outcome.retryAt, waitReason: `Waiting: ${outcome.reason}`.slice(0, 500) },
      });
      this.logger.log(
        `Enrollment ${enrollment.id} step ${currentStep.stepOrder} deferred to ` +
        `${outcome.retryAt.toISOString()}: ${outcome.reason}`,
      );
      return;
    }

    if (outcome.kind === 'SKIPPED') {
      // Permanent skip (missing contact field, org not connected, etc.).
      // Record a SKIPPED log row so the UI can show why nothing went out,
      // then advance the enrollment so it doesn't hang forever.
      await this.prisma.campaignMessageLog.create({
        data: {
          enrollmentId: enrollment.id,
          stepId: currentStep.id,
          channel: currentStep.channel,
          messageBody: renderedBody,
          status: 'SKIPPED',
        },
      });
      this.logger.warn(
        `Enrollment ${enrollment.id} step ${currentStep.stepOrder} skipped: ${outcome.reason}`,
      );
    } else {
      // SENT — record the log row with external ID if we have one.
      await this.prisma.campaignMessageLog.create({
        data: {
          enrollmentId: enrollment.id,
          stepId: currentStep.id,
          channel: currentStep.channel,
          messageBody: renderedBody,
          status: 'SENT',
          externalId: outcome.externalId,
        },
      });
    }

    // Note: Email touches are recorded inline in the EMAIL branch above (after
    // mailerService.sendAsDeals). SMS touches are recorded by
    // messagesService.sendMessage() via recordTouch('MESSAGE_SENT').
    // No additional recordTouch needed here — adding one would create duplicates.

    // Advance to next step (only reached for SENT or SKIPPED).
    const nextStep = steps.find((s: any) => s.stepOrder === currentStep.stepOrder + 1);
    if (nextStep) {
      // Step delays are cumulative from enrollment start, not from the
      // previous send. enrolledAt is the anchor.
      let nextSendAt = this.calculateNextSendAt(nextStep, enrollment.enrolledAt);

      // Catch-up safeguard: if a lead is backlogged (cumulative date is in
      // the past — common right after this fix is deployed, or whenever an
      // enrollment was paused and resumed), enforce a minimum 1-hour gap
      // from the send we just made so backlogged steps don't all fire on
      // the next cron tick. Fresh on-schedule enrollments are unaffected
      // because their cumulative date is always in the future.
      const minNext = new Date(Date.now() + 60 * 60 * 1000);
      if (nextSendAt < minNext) {
        nextSendAt = minNext;
      }
      // Then into the recipient's daytime. Last, so the hour gap above can
      // never push a 7:30 PM send to 8:30 PM.
      nextSendAt = await this.planSendAt(enrollment, nextStep, nextSendAt);

      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: {
          currentStepOrder: currentStep.stepOrder,
          nextSendAt,
          lastContactAt: outcome.kind === 'SENT' ? new Date() : enrollment.lastContactAt,
          waitReason: null,
        },
      });
    } else {
      // Last step done
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: {
          currentStepOrder: currentStep.stepOrder,
          status: 'COMPLETED',
          completedAt: new Date(),
          nextSendAt: null,
          lastContactAt: outcome.kind === 'SENT' ? new Date() : enrollment.lastContactAt,
          waitReason: null,
        },
      });
    }
  }

  /**
   * Move an enrollment past a switched-off step without sending or logging
   * anything. The next step gets its usual cumulative time, but never sooner
   * than now or an hour after the last message actually sent, so passing over
   * a step does not put two messages minutes apart.
   */
  private async skipInactiveStep(enrollment: any, steps: any[], step: any) {
    const nextStep = steps.find((s: any) => s.stepOrder === step.stepOrder + 1);
    if (!nextStep) {
      await this.prisma.campaignEnrollment.update({
        where: { id: enrollment.id },
        data: { currentStepOrder: step.stepOrder, status: 'COMPLETED', completedAt: new Date(), nextSendAt: null },
      });
      return;
    }
    const floors = [Date.now()];
    if (enrollment.lastContactAt) floors.push(new Date(enrollment.lastContactAt).getTime() + 60 * 60 * 1000);
    const planned = this.calculateNextSendAt(nextStep, enrollment.enrolledAt);
    const nextSendAt = await this.planSendAt(enrollment, nextStep, new Date(Math.max(planned.getTime(), ...floors)));
    await this.prisma.campaignEnrollment.update({
      where: { id: enrollment.id },
      data: { currentStepOrder: step.stepOrder, nextSendAt, waitReason: null },
    });
    this.logger.log(`Enrollment ${enrollment.id} passed over switched-off step ${step.stepOrder}`);
  }

  /**
   * A DEFERRED outcome when the trailing hour is already at the email ceiling,
   * or null when there is room to send.
   *
   * The retry time is derived rather than guessed: capacity frees when the
   * oldest send inside the window ages out of it, so that timestamp plus an
   * hour (plus a minute of slack for clock skew) is the first moment another
   * message is safe. Guessing a flat "try again in 10 minutes" would either
   * spin uselessly or idle longer than necessary.
   *
   * Set EMAIL_HOURLY_LIMIT to raise this once the Mailgun account is off
   * probation and the domain is warmed.
   */
  /**
   * The email ceiling as last looked up in this run, kept only once it says
   * wait: every email row after the first in a full run gets the same answer
   * without two more counts each. Cleared at the start of every run.
   */
  private emailThrottleCache: { at: number; outcome: StepOutcome } | null = null;

  private async emailThrottle(): Promise<StepOutcome | null> {
    const cached = this.emailThrottleCache;
    if (cached && Date.now() - cached.at < 60 * 1000) return cached.outcome;
    const outcome = await this.emailThrottleLookup();
    if (outcome) this.emailThrottleCache = { at: Date.now(), outcome };
    return outcome;
  }

  private async emailThrottleLookup(): Promise<StepOutcome | null> {
    const daily = await this.emailWindowThrottle(
      'daily', 'day',
      24 * 60 * 60 * 1000,
      this.config.get<string>('EMAIL_DAILY_LIMIT'),
      DEFAULT_EMAIL_DAILY_LIMIT,
    );
    if (daily) return daily;

    return this.emailWindowThrottle(
      'hourly', 'hour',
      60 * 60 * 1000,
      this.config.get<string>('EMAIL_HOURLY_LIMIT'),
      DEFAULT_EMAIL_HOURLY_LIMIT,
    );
  }

  /** One rolling-window ceiling. Returns DEFERRED at the limit, else null. */
  private async emailWindowThrottle(
    label: string,
    windowName: string,
    windowMs: number,
    configured: string | undefined,
    fallback: number,
  ): Promise<StepOutcome | null> {
    const limit = Number(configured ?? fallback);
    if (!Number.isFinite(limit) || limit <= 0) return null;

    const windowStart = new Date(Date.now() - windowMs);
    const sent = await this.prisma.email.count({
      where: { direction: 'outbound', sentAt: { gte: windowStart } },
    });
    if (sent < limit) return null;

    const oldest = await this.prisma.email.findFirst({
      where: { direction: 'outbound', sentAt: { gte: windowStart } },
      orderBy: { sentAt: 'asc' },
      select: { sentAt: true },
    });

    // Capacity frees when the oldest send in the window ages out of it.
    const freesAt = oldest?.sentAt
      ? new Date(oldest.sentAt.getTime() + windowMs + 60 * 1000)
      : new Date(Date.now() + 10 * 60 * 1000);
    // Never schedule into the past, and never tighter than the cron's own tick.
    const retryAt = new Date(Math.max(freesAt.getTime(), Date.now() + 5 * 60 * 1000));

    return {
      kind: 'DEFERRED',
      reason: `email ${label} limit reached (${sent}/${limit} in the last ${windowName})`,
      retryAt,
    };
  }

  /**
   * Channel dispatch. Returns a StepOutcome describing what happened:
   *   - SENT:    message actually left the building; advance the step.
   *   - RETRY:   transient failure (network, rate limit, provider 5xx); caller
   *              should leave the enrollment on this step and try again.
   *   - SKIPPED: lead/org permanently can't receive on this channel; caller
   *              should advance past the step without claiming success.
   *
   * All side effects on enrollment/log rows are handled by the caller.
   */
  private async dispatch(
    enrollment: any,
    lead: any,
    currentStep: any,
    renderedBody: string,
    renderedSubject: string | undefined,
  ): Promise<StepOutcome> {
    // The surplus outreach rules, read fresh at every send so a claim filed
    // or a hold put on mid-drip stops it. A refusal that clears by itself (a
    // hold, a claim on file, before day 110) waits with the step and the
    // attempts untouched, and carries on where it was. Any other ends it.
    if (lead.source === 'SURPLUS') {
      const d = await this.prisma.surplusDetail.findUnique({
        where: { leadId: lead.id },
        select: OUTREACH_CASE_SELECT,
      });
      const person = enrollment.heirId
        ? await this.prisma.surplusHeir.findUnique({
            where: { id: enrollment.heirId },
            select: { name: true, role: true, deceased: true, doNotCall: true },
          })
        : null;
      // A person removed from the case is skipped further down, with that reason.
      if (d && (!enrollment.heirId || person)) {
        const gate = outreachCriteria(
          { ...d, doNotContact: lead.doNotContact },
          person,
          { channel: 'drip' },
        );
        if (!gate.ok) {
          if (gate.waits) {
            const later = Date.now() + 24 * 60 * 60 * 1000;
            const opens = gate.opensAt ? gate.opensAt.getTime() : 0;
            return { kind: 'DEFERRED', reason: gate.detail!, retryAt: new Date(Math.max(later, opens)) };
          }
          return { kind: 'RULED_OUT', reason: gate.detail! };
        }
      }
    }

    // Stop all automated sends, read fresh: the cron's query already leaves
    // these out, but the switch may have gone on since it ran.
    const holdNow = await this.prisma.lead.findUnique({ where: { id: lead.id }, select: { sendsHeldAt: true } });
    if (holdNow?.sendsHeldAt) {
      return {
        kind: 'DEFERRED',
        reason: 'automated sends are stopped on this lead',
        retryAt: new Date(Date.now() + SENDS_HELD_RECHECK_MS),
      };
    }

    // A person on the case is read fresh, the same way the lead's emails are:
    // a number removed or a do not call set since enrollment wins.
    const heir = enrollment.heirId
      ? await this.prisma.surplusHeir.findUnique({
          where: { id: enrollment.heirId },
          select: HEIR_CONTACT_SELECT,
        })
      : null;
    if (enrollment.heirId) {
      if (!heir) return { kind: 'SKIPPED', reason: `case person ${enrollment.heirId} no longer exists` };
      const blocked = heirBlockedReason(heir);
      if (blocked) return { kind: 'SKIPPED', reason: blocked };
    }

    // Recipient-local send hours, checked at the moment of sending. Planning
    // aims inside them too, but retries, the hold, the backlog spread and a
    // campaign switched back on can all bring a send due at night. A held
    // send keeps its step and its attempt budget; it is just later.
    if (this.sendHours) {
      const window = effectiveWindow(currentStep.sendWindowStart, currentStep.sendWindowEnd);
      const textTo = currentStep.channel === 'TEXT' ? (heir ? heirTextNumber(heir) : lead.sellerPhone) : null;
      const zones = await this.sendHours.zonesFor({ leadId: lead.id, heirId: enrollment.heirId ?? null, phone: textTo });
      const now = new Date();
      if (!isAllowed(now, zones, window)) {
        return {
          kind: 'DEFERRED',
          reason: `outside send hours where the recipient is (${zones.join(', ')})`,
          retryAt: sendTimeFor(now, zones, window, enrollment.id),
        };
      }
    }

    if (currentStep.channel === 'TEXT' && heir) {
      const to = heirTextNumber(heir);
      if (!to) {
        return { kind: 'SKIPPED', reason: `${heir.name} has no phone number clear to text` };
      }
      // The claimant's Do Not Contact is the claimant's alone. This person's
      // own opt-out was checked above (heirBlockedReason).
      const fromNumber = enrollment.campaign?.fromNumber || undefined;
      return this.sendWithRetry(enrollment, currentStep, async () => {
        // The person's own number, on the claim's thread. sendMessage checks it
        // is one this lead holds and refuses a flagged one.
        const sent: any = await this.messagesService.sendMessage(lead.id, renderedBody, undefined, fromNumber, to, 'drip');
        // The message id ties the step to Twilio's delivery status (drip stats).
        return sent?.id || undefined;
      });
    }

    if (currentStep.channel === 'TEXT') {
      if (!lead.sellerPhone) {
        return { kind: 'SKIPPED', reason: `lead ${lead.id} has no sellerPhone` };
      }
      if (lead.doNotContact) {
        return { kind: 'SKIPPED', reason: `lead ${lead.id} marked doNotContact` };
      }
      // The campaign's own number when it has one, e.g. a Florida surplus
      // campaign on the Jacksonville line. Undefined falls through to the
      // per-lead rules: the number already on this thread, else the org
      // default. Passing it does not trust it; PhoneNumbersService matches it
      // against the active SMS numbers and falls back if it no longer is one.
      const fromNumber = enrollment.campaign?.fromNumber || undefined;

      return this.sendWithRetry(enrollment, currentStep, async () => {
        // sendMessage returns null when throttled (recent outbound to the
        // same lead within 5 min). Treat that as a retryable failure so the
        // step doesn't silently advance.
        const result = await this.messagesService.sendMessage(
          lead.id,
          renderedBody,
          undefined,
          fromNumber,
          undefined,
          'drip',
        );
        if (result === null) {
          throw new Error('throttled — another outbound was sent <5 min ago');
        }
        // The message id ties the step to Twilio's delivery status (drip stats).
        return (result as any)?.id || undefined;
      });
    }

    if (currentStep.channel === 'EMAIL') {
      // The claimant's opt-out covers email as well as texts. This branch
      // never checked it, so a claimant who texted STOP kept getting the
      // campaign's emails. Re-read, since the enrollment's lead may be stale.
      if (!heir) {
        const fresh = await this.prisma.lead.findUnique({ where: { id: lead.id }, select: { doNotContact: true } });
        if (lead.doNotContact || fresh?.doNotContact) {
          return { kind: 'SKIPPED', reason: `lead ${lead.id} marked doNotContact` };
        }
      }
      // The address picked at enrollment while it is still on the lead, else
      // the lead's first email. Read fresh, so an address deleted from the
      // lead since enrollment is never mailed.
      // A person on the case is mailed on their own addresses, never the
      // claimant's.
      const emailSource = heir
        ? null
        : await this.prisma.lead.findUnique({
            where: { id: lead.id },
            select: LEAD_EMAILS_SELECT,
          });
      const to = campaignEmailFor(enrollment.toEmail, heir ? heirEmails(heir) : knownEmails(emailSource));
      if (!to) {
        return { kind: 'SKIPPED', reason: heir ? `${heir.name} has no email` : `lead ${lead.id} has no email` };
      }
      const orgId = lead.organizationId;
      if (!orgId) {
        return { kind: 'SKIPPED', reason: `lead ${lead.id} has no organizationId` };
      }
      const brand = this.brands ? await this.brands.forLead(lead) : brandForLeadSource(lead.source);
      const dealsFrom = brand.email?.fromAddress || 'the company address';

      // Daily then hourly ceilings, across ALL outbound email rather than just
      // this campaign or this sender, because Mailgun's limits are per domain
      // and every one of our senders shares one. Crossing them does not merely
      // reject the extra message: it locks the domain out, taking the daily
      // brief and every reply down with the campaign.
      //
      // Deliberately still counted across brands even though each brand now
      // has its own domain and so its own limit. The ceiling is conservative
      // rather than wrong, and a shared counter cannot let a second brand
      // quietly lift the total we send. Split it per domain if Dig Deeper
      // volume ever makes the shared ceiling the binding constraint.
      const throttle = await this.emailThrottle();
      if (throttle) {
        // Spread the waiting rows over half an hour after capacity frees,
        // rather than every one of them due in the same minute.
        if (throttle.kind !== 'DEFERRED') return throttle;
        return {
          ...throttle,
          retryAt: new Date(throttle.retryAt.getTime() + spreadMinutes(enrollment.id, 30) * 60 * 1000),
        };
      }

      // A person's link unsubscribes that person, not the claimant.
      const unsubUrl = this.mailerService.buildUnsubscribeUrl(lead.id, heir?.id);
      return this.sendWithRetry(enrollment, currentStep, async () => {
        const email = await this.mailerService.sendAsDeals({
          orgId,
          to,
          subject: renderedSubject || 'Following up on your property',
          bodyText: renderedBody,
          leadId: lead.id,
          listUnsubscribeUrl: unsubUrl,
          brand,
          // Owner, 2026-12-09: opens are tracked on drip emails only.
          trackOpens: true,
        });
        // MailerService persists the Email row but does not touch the lead;
        // record the EMAIL_SENT touch here to keep pipeline tracking accurate.
        await this.leadsService.recordTouch(lead.id, 'EMAIL_SENT', {
          description: `Email sent to ${to} from ${dealsFrom}`,
          metadata: { subject: renderedSubject, mailgunId: email.mailgunId },
        });
        return email.mailgunId || `${lead.id}-${Date.now()}`;
      });
    }

    return { kind: 'SKIPPED', reason: `unknown channel ${currentStep.channel}` };
  }

  /**
   * Try the given send function up to 3 times with backoff. Returns SENT on
   * success or RETRY with the last error message if all attempts throw.
   */
  private async sendWithRetry(
    enrollment: any,
    currentStep: any,
    doSend: () => Promise<string | undefined>,
  ): Promise<StepOutcome> {
    const delays = [0, 1000, 5000];
    let lastErr: any;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, delays[attempt]));
      }
      try {
        const externalId = await doSend();
        return { kind: 'SENT', externalId };
      } catch (err) {
        lastErr = err;

        // A step that would tell a relative the amount, or the claimant the
        // source before signing, is not going out on any attempt. Skipped,
        // with the reason on the log row, and the sequence moves on.
        if (err instanceof DisclosureHoldException) {
          this.logger.warn(`Held [${currentStep.channel}] enrollment=${enrollment.id}: ${err.message}`);
          return { kind: 'SKIPPED', reason: err.message };
        }

        // Refusals that the next attempt would meet again. None is retried.
        if (err instanceof SendRefusedError) {
          this.logger.warn(`Refused (${err.kind}) [${currentStep.channel}] enrollment=${enrollment.id}: ${err.message}`);
          if (err.kind === 'held') {
            return {
              kind: 'DEFERRED',
              reason: err.message,
              retryAt: new Date(Date.now() + SENDS_HELD_RECHECK_MS),
            };
          }
          if (err.kind === 'duplicate') return { kind: 'SKIPPED', reason: err.message };
          return { kind: 'STOPPED', reason: err.message };
        }

        // A sending limit is not a failure to retry into. Retrying burns more
        // of the very quota that is exhausted (Mailgun counts requests, not
        // just delivered mail), so stop here and come back when Mailgun says
        // to. Its own "try again after" beats any ceiling we keep ourselves.
        if (isMailgunRateLimit(err)) {
          const quoted = parseMailgunRetryAfter(err);
          const retryAt = new Date(
            Math.max(
              (quoted ?? new Date(Date.now() + 30 * 60 * 1000)).getTime(),
              Date.now() + 5 * 60 * 1000,
            ),
          );
          this.logger.warn(
            `Rate limited [${currentStep.channel}] enrollment=${enrollment.id}, ` +
            `holding until ${retryAt.toISOString()}: ${describeMailgunError(err)}`,
          );
          return {
            kind: 'DEFERRED',
            reason: `provider rate limit: ${describeMailgunError(err)}`,
            retryAt,
          };
        }

        this.logger.warn(
          `Send attempt ${attempt + 1} failed [${currentStep.channel}] enrollment=${enrollment.id}: ${describeMailgunError(err)}`,
          err?.stack,
        );
      }
    }
    return {
      kind: 'RETRY',
      reason: `all 3 send attempts failed: ${describeMailgunError(lastErr)}`,
    };
  }

  renderTemplate(
    body: string,
    lead: LeadForTemplate,
    org?: { name: string } | null,
    recipient?: TemplateRecipient | null,
    /** The company name from BrandsService. Omitted falls back to the old rule. */
    businessName?: string,
  ): string {
    const offerAmount = lead.askingPrice
      ? `$${Math.round(lead.askingPrice).toLocaleString()}`
      : '';
    const arvEstimate = lead.arv
      ? `$${Math.round(lead.arv).toLocaleString()}`
      : '';
    const companyName =
      businessName ||
      businessNameForLead(lead.source, org?.name, this.config.get<string>('EMAIL_FROM_NAME') || 'Quick Cash Home Buyers');

    const claimantName = [lead.sellerFirstName, lead.sellerLastName].filter(Boolean).join(' ');
    const to = recipient
      ? splitOwnerName(recipient.name)
      : { firstName: lead.sellerFirstName || '', lastName: lead.sellerLastName || '' };

    return body
      .replace(/\{\{firstName\}\}/g, to.firstName)
      .replace(/\{\{lastName\}\}/g, to.lastName)
      .replace(/\{\{claimantName\}\}/g, claimantName)
      .replace(/\{\{propertyAddress\}\}/g, lead.propertyAddress || '')
      .replace(/\{\{city\}\}/g, lead.propertyCity || '')
      .replace(/\{\{state\}\}/g, lead.propertyState || '')
      .replace(/\{\{offerAmount\}\}/g, offerAmount)
      .replace(/\{\{arvEstimate\}\}/g, arvEstimate)
      .replace(/\{\{companyName\}\}/g, companyName)
      .replace(/\{\{senderName\}\}/g, companyName)
      .replace(/\{\{[^}]+\}\}/g, ''); // clear any remaining merge fields
  }

  /**
   * Compute when a step should fire. delayDays/delayHours are interpreted as
   * CUMULATIVE offsets from `enrollmentStart`, not from the previous send —
   * so a campaign with steps [0d, 1d, 2d, 3d] fires on day 0, day 1, day 2,
   * day 3 from enrollment, not day 0, 1, 3, 6.
   *
   * If `enrollmentStart` is omitted (legacy callers), falls back to "now"
   * which preserves the old behavior.
   */
  calculateNextSendAt(step: any, enrollmentStart?: Date): Date {
    const base = enrollmentStart ? new Date(enrollmentStart.getTime()) : new Date();
    const next = new Date(base.getTime());
    next.setDate(next.getDate() + (step.delayDays ?? 0));
    next.setHours(next.getHours() + (step.delayHours ?? 0));
    // The step's send window is applied by planSendAt, in the recipient's own
    // time. It used to be applied here in Chicago time, and an evening send
    // past the window landed a day later than meant.
    return next;
  }

}

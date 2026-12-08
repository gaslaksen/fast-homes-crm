import { Injectable, Logger, forwardRef, Inject, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import Twilio from 'twilio';
import { OptOutService } from '../opt-out/opt-out.service';
import { PrismaService } from '../prisma/prisma.service';
import { CallsService } from './calls.service';
import {
  formatPhoneNumber,
  LeadSource,
  SurplusCallOutcome,
  SurplusObjection,
  SURPLUS_CALL_OUTCOME_LABEL,
  SURPLUS_OBJECTION_LABEL,
  surplusFollowUpRule,
  surplusCallConnected,
} from '@fast-homes/shared';

/** What the summary screen sends after a call. Only `disposition` is universal. */
export interface CallDispositionInput {
  disposition: string;
  notes?: string;
  /** SurplusCallOutcome, on a surplus lead. */
  outcome?: string | null;
  /** SurplusObjection, when one was raised. */
  objection?: string | null;
  scriptVersion?: string | null;
  voicemailVersion?: string | null;
  /** ISO datetime the caller committed to. Becomes a Task. */
  followUpAt?: string | null;
  /**
   * Who picked up, when it was not the person the number is filed under. The
   * number moves to them (or to a new person on the case) and the texts and
   * calls already on it are re-filed, so the thread reads true.
   */
  answeredBy?:
    | { claimant: true }
    | { heirId: string }
    | { newPerson: { name: string; role?: string | null; relationship?: string | null } }
    | null;
}

function surplusOutcomeOf(raw?: string | null): SurplusCallOutcome | null {
  if (!raw) return null;
  return (Object.values(SurplusCallOutcome) as string[]).includes(raw)
    ? (raw as SurplusCallOutcome)
    : null;
}

function surplusObjectionOf(raw?: string | null): SurplusObjection | null {
  if (!raw) return null;
  return (Object.values(SurplusObjection) as string[]).includes(raw) ? (raw as SurplusObjection) : null;
}

/** The task title reads as the thing to do, not the outcome it came from. */
function followUpTitle(outcome: SurplusCallOutcome | null, name: string): string {
  switch (outcome) {
    case SurplusCallOutcome.WANTS_PACKET:
      return `Send the credibility packet and follow up with ${name}`;
    case SurplusCallOutcome.SPOKE_RELATIVE:
      return `Follow up with ${name} after the message was passed along`;
    case SurplusCallOutcome.CALLBACK_SCHEDULED:
      return `Callback with ${name}`;
    case SurplusCallOutcome.NO_ANSWER_VOICEMAIL:
    case SurplusCallOutcome.NO_ANSWER:
      return `Call ${name} again`;
    default:
      return `Follow up with ${name}`;
  }
}
import { PhoneNumbersService, numberKey, prettyNumber } from '../phone-numbers/phone-numbers.service';
import { SurplusProgressService } from '../surplus/surplus-progress.service';
import { isCountyPrepOutcome } from '../surplus/surplus-county-readiness.util';
import { SurplusNumbersService } from '../surplus/surplus-numbers.service';
import { LeadPhonesService } from '../phone-numbers/lead-phones.service';
import { TouchService } from '../leads/touch.service';
import { appendVoicemailTwiml, voicemailGreetingFor } from './voicemail.util';
import {
  MISSED_DIAL_OUTCOMES,
  STUCK_INBOUND_MS,
  callOutcome,
  callerDisplayName,
  isInboundCall,
} from './call-outcome.util';

const AccessToken = Twilio.jwt.AccessToken;
const VoiceGrant = AccessToken.VoiceGrant;
const VoiceResponse = Twilio.twiml.VoiceResponse;

/** Twilio call and dial statuses to the CallLog status we keep. */
const STATUS_MAP: Record<string, string> = {
  completed: 'completed',
  answered: 'completed',
  busy: 'completed',
  'no-answer': 'completed',
  failed: 'failed',
  canceled: 'completed',
};

/** CallStatus values that mean the call itself is over. */
const FINAL_CALL_STATUSES = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

/**
 * Browser-based softphone on Twilio Programmable Voice.
 *
 * Flow:
 *  1. Browser asks /calls/twilio/token for a short-lived access token (identity = userId).
 *  2. @twilio/voice-sdk Device registers with that token.
 *  3. On dial, Twilio POSTs the TwiML App Voice URL -> generateDialTwiml() returns
 *     <Dial callerId=ourNumber><Number>lead</Number></Dial> and a CallLog row is opened.
 *  4. Status + recording callbacks update that CallLog by CallSid.
 *
 * Entirely dormant until TWILIO_API_KEY_SID / SECRET / TWIML_APP_SID are set.
 */
@Injectable()
export class TwilioVoiceService {
  private readonly logger = new Logger(TwilioVoiceService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => CallsService))
    private readonly callsService: CallsService,
    private readonly phoneNumbers: PhoneNumbersService,
    private readonly leadPhones: LeadPhonesService,
    private readonly touch: TouchService,
    /** Moves a surplus case's stage and owner as a side effect of the call. */
    private readonly progress?: SurplusProgressService,
    /** Moves a number to the person who actually answered it. */
    private readonly numbers?: SurplusNumbersService,
    /** The one opt-out. Optional only so specs can build the service bare. */
    private readonly optOut?: OptOutService,
  ) {}

  private get optOutService(): OptOutService {
    if (!this.optOut) throw new Error('OptOutService is not available');
    return this.optOut;
  }

  /**
   * Public base URL Twilio uses to reach our callbacks. Prefer API_URL, fall
   * back to TWILIO_WEBHOOK_BASE_URL so status/recording callbacks keep working
   * even if only one is configured.
   */
  callbackBase(): string {
    const base =
      this.config.get<string>('API_URL') ||
      this.config.get<string>('TWILIO_WEBHOOK_BASE_URL') ||
      '';
    if (!base) {
      this.logger.warn(
        'Neither API_URL nor TWILIO_WEBHOOK_BASE_URL is set — Twilio status/recording callbacks will not fire',
      );
    }
    return base.replace(/\/+$/, '');
  }

  isConfigured(): boolean {
    return !!(
      this.config.get<string>('TWILIO_ACCOUNT_SID') &&
      this.config.get<string>('TWILIO_API_KEY_SID') &&
      this.config.get<string>('TWILIO_API_KEY_SECRET') &&
      this.config.get<string>('TWILIO_TWIML_APP_SID')
    );
  }

  /**
   * Mint a Voice access token. identity = userId.
   *
   * For `platform === 'ios'` we attach the APNs VoIP push credential so the
   * mobile SDK can register for incoming calls (Twilio sends a VoIP push that
   * the Twilio Voice RN SDK turns into a CallKit ring). The browser path omits
   * it and relies on `incomingAllow` for WebRTC.
   */
  generateToken(
    identity: string,
    platform?: string,
  ): { token: string; identity: string } {
    const accountSid = this.config.get<string>('TWILIO_ACCOUNT_SID');
    const apiKeySid = this.config.get<string>('TWILIO_API_KEY_SID');
    const apiKeySecret = this.config.get<string>('TWILIO_API_KEY_SECRET');
    const twimlAppSid = this.config.get<string>('TWILIO_TWIML_APP_SID');

    if (!accountSid || !apiKeySid || !apiKeySecret || !twimlAppSid) {
      throw new Error(
        'Twilio Voice not configured (need TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_TWIML_APP_SID)',
      );
    }

    // Token TTL: 1 hour. Clients refresh via the SDK's tokenWillExpire event.
    const token = new AccessToken(accountSid, apiKeySid, apiKeySecret, {
      identity,
      ttl: 3600,
    });

    const pushCredentialSid = this.config.get<string>(
      'TWILIO_APN_PUSH_CREDENTIAL_SID',
    );

    token.addGrant(
      new VoiceGrant({
        outgoingApplicationSid: twimlAppSid,
        incomingAllow: true,
        ...(platform === 'ios' && pushCredentialSid ? { pushCredentialSid } : {}),
      }),
    );

    return { token: token.toJwt(), identity };
  }

  /**
   * Build the TwiML that connects the browser leg to the seller's phone.
   * Called by the TwiML App Voice webhook. `params` is the Twilio request body.
   */
  async generateDialTwiml(params: Record<string, string>): Promise<string> {
    const response = new VoiceResponse();

    const to = formatPhoneNumber(params.To || params.to || '');
    const callSid = params.CallSid || '';
    const leadId = params.leadId || params.LeadId || null;
    // From looks like "client:<userId>" for browser-originated calls
    const userId = (params.From || '').replace(/^client:/, '') || null;

    // The browser sends the caller ID it picked. Never trust it directly: an
    // arbitrary value here would let the client spoof any number on the
    // account, so resolve it against the configured allowlist.
    const callerId = await this.resolveCallerId(params.callerId || params.CallerId);

    if (!to || !callerId) {
      this.logger.warn(
        `Twilio voice webhook missing ${!to ? 'To' : 'callerId'}, rejecting call`,
      );
      response.say('We could not place this call. Please try again.');
      return response.toString();
    }

    // A number flagged on a do-not-call registry, a litigator list or with a
    // TCPA restriction is shown with its flag in the web panel and the app,
    // and the decision to dial it belongs to the person making the call. It is
    // not refused here; the log keeps a record that a flagged number was rung.
    if (leadId) {
      const flag = await this.leadPhones.dncFor(leadId, to).catch(() => null);
      if (flag) {
        this.logger.warn(`Dialling ${to} for lead ${leadId}, which is flagged ${flag}`);
      }
    }

    const conferenceName = this.conferenceNameFor(callSid);
    // Whose number this is on the lead: a relative's or heir's, or null for
    // the lead's own, so the call is filed under the person it rang.
    const heirId = leadId ? await this.leadPhones.heirIdForNumber(leadId, to).catch(() => null) : null;

    // Open a CallLog row keyed by the browser leg's CallSid
    if (callSid) {
      try {
        await this.prisma.callLog.upsert({
          where: { twilioCallSid: callSid },
          create: {
            twilioCallSid: callSid,
            leadId,
            initiatedByUserId: userId,
            fromNumber: callerId,
            toNumber: to,
            status: 'in-progress',
            type: 'twilio_browser',
            conferenceName,
            heirId,
          },
          update: { status: 'in-progress', toNumber: to, conferenceName, heirId },
        });
      } catch (err: any) {
        this.logger.error(`Failed to open CallLog for ${callSid}: ${err.message}`);
      }
    }

    // Dialling IS a touch, whether or not they pick up. Recorded here at the
    // point the call is placed rather than on an answer webhook, because an
    // unanswered call is still an attempt and is exactly what the "last
    // touched" column exists to age.
    if (leadId) {
      await this.touch.record(leadId, 'CALL_PLACED', {
        userId: userId || undefined,
        description: `Outbound call to ${to}`,
        metadata: { callSid, to, from: callerId },
      });
      // The first teammate to pick up a surplus case owns it.
      await this.progress?.owned(leadId, userId, 'first call');
    }

    const apiBase = this.callbackBase();
    const recordCalls =
      (this.config.get<string>('TWILIO_RECORD_CALLS') || 'false').toLowerCase() === 'true';

    // Two-party-consent safety: optional spoken disclosure before connecting
    const disclosure = this.config.get<string>('TWILIO_RECORDING_DISCLOSURE');
    if (recordCalls && disclosure) {
      response.say(disclosure);
    }

    // Dial the seller immediately, as an independent leg that joins the same
    // conference.
    //
    // An earlier version deferred this to the conference-status webhook so the
    // seller could be added with earlyMedia (which gives true ringback). That
    // made placing a call depend on an inbound webhook arriving, and when it
    // did not, the call silently did nothing at all. Dialling here instead
    // means a call either connects or fails loudly. Ringback is handled by
    // waitUrl below.
    try {
      const customerCall = await this.client().calls.create({
        to,
        from: callerId,
        twiml: this.participantTwiml(conferenceName, 'customer'),
        statusCallback: apiBase ? `${apiBase}/calls/twilio/status` : undefined,
        statusCallbackMethod: 'POST',
        statusCallbackEvent: ['completed'],
      });
      // Needed to cancel this leg if the agent hangs up before it is answered.
      if (callSid && customerCall?.sid) {
        await this.prisma.callLog
          .update({ where: { twilioCallSid: callSid }, data: { customerCallSid: customerCall.sid } })
          .catch((err) =>
            this.logger.warn(`Failed to store customer CallSid for ${callSid}: ${err.message}`),
          );
      }
    } catch (err: any) {
      this.logger.error(`Failed to dial ${to} for ${callSid}: ${err.message}`);
      response.say('We could not reach that number. Please try again.');
      return response.toString();
    }

    const dial = response.dial({
      // Agent leg joins with no caller ID of its own; the seller's leg carries
      // the outbound caller ID.
      action: apiBase ? `${apiBase}/calls/twilio/status` : undefined,
      method: 'POST',
    });
    dial.conference(
      {
        participantLabel: 'agent',
        startConferenceOnEnter: true,
        // Left false so a warm transfer can drop the agent without killing the
        // call. A normal hangup is covered by the seller's endConferenceOnExit.
        endConferenceOnExit: false,
        beep: 'false',
        // What the agent hears while the seller's phone rings. Twilio's default
        // here is hold music, which does not sound like placing a call, so this
        // points at TwiML that loops a ring tone until the call connects.
        ...(this.ringbackUrl()
          ? { waitUrl: this.ringbackUrl(), waitMethod: 'GET' as const }
          : {}),
        ...(apiBase
          ? {
              statusCallback: `${apiBase}/calls/twilio/conference-status`,
              statusCallbackMethod: 'POST' as const,
              // 'leave' matters: it is how we learn the agent hung up, which is
              // the only signal that the seller's leg should be torn down too.
              statusCallbackEvent: ['start', 'end', 'leave'],
            }
          : {}),
        ...(recordCalls
          ? {
              record: 'record-from-start' as const,
              recordingStatusCallback: apiBase ? `${apiBase}/calls/twilio/recording` : undefined,
              recordingStatusCallbackMethod: 'POST' as const,
            }
          : {}),
      },
      conferenceName,
    );

    return response.toString();
  }

  /**
   * Conference status webhook. Bookkeeping only.
   *
   * The seller is dialled up front in generateDialTwiml, not from here. An
   * earlier version added them on `conference-start` so they could join with
   * earlyMedia, but that made every outbound call depend on this webhook
   * arriving, and a call that never dialled gave no visible error at all.
   */
  async handleConferenceStatus(params: Record<string, string>): Promise<void> {
    const event = params.StatusCallbackEvent || '';
    const conferenceName = params.FriendlyName || '';
    if (!conferenceName) return;

    if (event === 'conference-end') {
      await this.prisma.callLog
        .updateMany({ where: { conferenceName }, data: { status: 'completed' } })
        .catch((err) =>
          this.logger.warn(`Failed to close out ${conferenceName}: ${err.message}`),
        );
      return;
    }

    if (event === 'participant-leave') {
      await this.handleAgentLeave(params, conferenceName);
    }
  }

  /**
   * Tear the whole call down when the agent hangs up.
   *
   * The agent's conference participant is deliberately `endConferenceOnExit:
   * false`, so that a warm transfer can drop them without cutting off the
   * seller. The cost is that an ordinary hangup leaves everything running: the
   * seller keeps ringing, or sits alone in the conference listening to wait
   * audio. So the teardown is explicit here.
   *
   * Both legs are ended, not just the conference. Ending a conference does
   * nothing to a leg that is still ringing an unanswered phone, which is the
   * case that had sellers' phones ringing after the agent had already given up.
   */
  private async handleAgentLeave(params: Record<string, string>, conferenceName: string) {
    const log = await this.prisma.callLog
      .findFirst({ where: { conferenceName } })
      .catch(() => null);
    if (!log) return;

    // Only the agent leaving triggers this. The seller leaving already ends the
    // conference via their own endConferenceOnExit.
    const leaverSid = params.CallSid || '';
    const isAgent =
      params.ParticipantLabel === 'agent' ||
      (!!log.twilioCallSid && leaverSid === log.twilioCallSid);
    if (!isAgent) return;

    // A completed transfer is the one case where the agent leaves on purpose
    // and the call must survive.
    if (log.transferState === 'transferred') {
      this.logger.log(`Agent left ${conferenceName} after a transfer; leaving the call up`);
      return;
    }

    this.logger.log(`📴 Agent hung up ${conferenceName}, ending the call`);

    if (log.customerCallSid) await this.endCall(log.customerCallSid);

    // Belt and braces: also close the conference, which removes anyone else
    // still in it (for example a consult leg from an abandoned warm transfer).
    //
    // A 404 here is the good outcome, not a failure: ending the last leg above
    // usually empties the conference, and Twilio tears an empty conference down
    // on its own before this call lands. Only a different error is worth
    // surfacing.
    const conferenceSid = params.ConferenceSid;
    if (conferenceSid) {
      await this.client()
        .conferences(conferenceSid)
        .update({ status: 'completed' })
        .catch((err: any) => {
          if (err?.status === 404 || err?.code === 20404) {
            this.logger.log(`Conference ${conferenceName} had already ended`);
            return;
          }
          this.logger.warn(`Could not end conference ${conferenceName}: ${err.message}`);
        });
    }
  }

  /**
   * End a call leg whatever state it is in.
   *
   * Twilio wants `completed` for a call in progress and `canceled` for one that
   * is still queued or ringing, and rejects the wrong one, so try the second if
   * the first is refused. This is what actually stops an unanswered phone from
   * continuing to ring.
   */
  private async endCall(callSid: string) {
    const client = this.client();
    try {
      await client.calls(callSid).update({ status: 'completed' });
    } catch {
      await client
        .calls(callSid)
        .update({ status: 'canceled' })
        .catch((err: any) =>
          this.logger.warn(`Could not end call ${callSid}: ${err.message}`),
        );
    }
  }

  // ── Conference helpers ────────────────────────────────────────────────────

  private client() {
    return Twilio(
      this.config.get<string>('TWILIO_ACCOUNT_SID'),
      this.config.get<string>('TWILIO_AUTH_TOKEN'),
    );
  }

  /** Conference name derived from the agent leg's CallSid, so the browser only
   *  ever has to send its own CallSid to address the call. */
  private conferenceNameFor(callSid: string): string {
    return `dc-${callSid}`;
  }

  /** Absolute URL of the generated ring tone audio. */
  ringbackAudioUrl(): string {
    const apiBase = this.callbackBase();
    return apiBase ? `${apiBase}/calls/twilio/ringback.wav` : '';
  }

  /**
   * What the agent hears while the seller's phone rings.
   *
   * Points at the TwiML endpoint, not the .wav: Twilio plays a static file at
   * waitUrl once and then falls silent, whereas the TwiML wraps it in
   * <Play loop="0"> which repeats until the call connects.
   *
   * TWILIO_RINGBACK_URL overrides it with any URL returning audio or TwiML.
   */
  private ringbackUrl(): string {
    const override = (this.config.get<string>('TWILIO_RINGBACK_URL') || '').trim();
    if (override) return override;
    const apiBase = this.callbackBase();
    return apiBase ? `${apiBase}/calls/twilio/ringback` : '';
  }

  /** TwiML for a leg that joins an existing conference. */
  private participantTwiml(conferenceName: string, label: string): string {
    const vr = new VoiceResponse();
    const dial = vr.dial();
    dial.conference(
      {
        participantLabel: label,
        startConferenceOnEnter: true,
        // Seller hangs up -> the call is over, including any consult leg.
        endConferenceOnExit: true,
        beep: 'false',
      },
      conferenceName,
    );
    return vr.toString();
  }


  /**
   * Outbound caller IDs the dialer may present. Delegates to PhoneNumbersService
   * so voice and SMS share one list, managed in Settings > Phone Numbers.
   */
  async listCallerIds(): Promise<{ number: string; label: string; isDefault: boolean }[]> {
    const list = await this.phoneNumbers.list({ channel: 'voice' });
    // The default first, and flagged, because the dialer opens on whatever
    // comes back first. Without this the picker ignored Settings > Phone
    // Numbers and every call went out from the oldest number on the list.
    return list
      .map((n) => ({ number: n.number, label: n.label, isDefault: !!n.isDefault }))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  /**
   * Validate a client-supplied caller ID against the allowlist.
   *
   * Falls back to TWILIO_PHONE_NUMBER if the lookup itself fails. Placing a
   * call must never depend on a database read succeeding: an unhandled throw
   * here returns no TwiML to Twilio, and the call dies before it dials.
   */
  private async resolveCallerId(requested?: string): Promise<string> {
    try {
      return await this.phoneNumbers.resolve(requested, 'voice');
    } catch (err: any) {
      const fallback = this.config.get<string>('TWILIO_PHONE_NUMBER') || '';
      this.logger.error(
        `Caller ID lookup failed (${err.message}); falling back to ${fallback || 'no number'}`,
      );
      return fallback;
    }
  }

  /** Look up the live conference for an agent call, or null if it has ended. */
  private async findConference(callSid: string) {
    const friendlyName = this.conferenceNameFor(callSid);
    const list = await this.client().conferences.list({
      friendlyName,
      status: 'in-progress',
      limit: 1,
    });
    return list[0] ?? null;
  }

  /** Put the seller on hold (or take them off). */
  async setHold(callSid: string, hold: boolean): Promise<{ ok: boolean }> {
    const conf = await this.findConference(callSid);
    if (!conf) throw new Error('Call is no longer active');
    await this.client()
      .conferences(conf.sid)
      .participants('customer')
      .update({ hold });
    this.logger.log(`${hold ? '⏸' : '▶️'} Hold=${hold} for call ${callSid}`);
    return { ok: true };
  }

  /**
   * Blind transfer: dial the target into the conference and drop the agent
   * immediately. The seller hears ringing until the target picks up.
   */
  async blindTransfer(callSid: string, rawTo: string): Promise<{ ok: boolean }> {
    const to = formatPhoneNumber(rawTo || '');
    if (!to) throw new Error('A transfer destination is required');

    const conf = await this.findConference(callSid);
    if (!conf) throw new Error('Call is no longer active');

    const callerId = await this.resolveCallerId();
    const client = this.client();

    await client.conferences(conf.sid).participants.create({
      to,
      from: callerId,
      label: 'consult',
      earlyMedia: true,
      endConferenceOnExit: true,
    });

    // Mark the transfer BEFORE dropping the agent. Removing them fires
    // participant-leave, and that handler ends the whole call unless it can see
    // the leave was a transfer. Reversed, a transfer hangs up on the seller.
    await this.markTransfer(callSid, 'transferred', to);
    await this.dropAgent(conf.sid);

    this.logger.log(`➡️  Blind transfer of ${callSid} to ${to}`);
    return { ok: true };
  }

  /**
   * Warm transfer step 1: hold the seller and dial the target so the agent can
   * brief them privately. Both agent and target stay in the conference; the
   * seller is on hold and hears nothing.
   */
  async startWarmTransfer(callSid: string, rawTo: string): Promise<{ ok: boolean }> {
    const to = formatPhoneNumber(rawTo || '');
    if (!to) throw new Error('A transfer destination is required');

    const conf = await this.findConference(callSid);
    if (!conf) throw new Error('Call is no longer active');

    const client = this.client();
    await client.conferences(conf.sid).participants('customer').update({ hold: true });
    await client.conferences(conf.sid).participants.create({
      to,
      from: await this.resolveCallerId(),
      label: 'consult',
      earlyMedia: true,
      endConferenceOnExit: false,
    });

    await this.markTransfer(callSid, 'warm_consulting', to);
    this.logger.log(`🤝 Warm transfer consult started for ${callSid} to ${to}`);
    return { ok: true };
  }

  /**
   * Warm transfer step 2a: hand off. Take the seller off hold, make the target
   * the party whose exit ends the call, and drop the agent.
   */
  async completeWarmTransfer(callSid: string): Promise<{ ok: boolean }> {
    const conf = await this.findConference(callSid);
    if (!conf) throw new Error('Call is no longer active');

    const client = this.client();
    await client.conferences(conf.sid).participants('consult').update({ endConferenceOnExit: true });
    await client.conferences(conf.sid).participants('customer').update({ hold: false });

    // Mark the transfer BEFORE dropping the agent, so the participant-leave
    // handler can tell this apart from the agent simply hanging up.
    const log = await this.prisma.callLog.findUnique({ where: { twilioCallSid: callSid } });
    await this.markTransfer(callSid, 'transferred', log?.transferTo ?? null);
    await this.dropAgent(conf.sid);

    this.logger.log(`✅ Warm transfer of ${callSid} completed`);
    return { ok: true };
  }

  /**
   * Warm transfer step 2b: back out. Drop the target and return the seller to
   * the agent.
   */
  async cancelWarmTransfer(callSid: string): Promise<{ ok: boolean }> {
    const conf = await this.findConference(callSid);
    if (!conf) throw new Error('Call is no longer active');

    const client = this.client();
    try {
      await client.conferences(conf.sid).participants('consult').remove();
    } catch (err: any) {
      // Target may have already hung up; taking the seller off hold still matters.
      this.logger.warn(`Consult leg already gone for ${callSid}: ${err.message}`);
    }
    await client.conferences(conf.sid).participants('customer').update({ hold: false });

    await this.markTransfer(callSid, null, null);
    this.logger.log(`↩️  Warm transfer of ${callSid} cancelled`);
    return { ok: true };
  }

  /** Remove the agent without ending the conference. */
  private async dropAgent(conferenceSid: string) {
    const client = this.client();
    try {
      await client.conferences(conferenceSid).participants('agent').remove();
    } catch (err: any) {
      this.logger.warn(`Could not drop agent from ${conferenceSid}: ${err.message}`);
    }
  }

  private async markTransfer(callSid: string, state: string | null, to: string | null) {
    await this.prisma.callLog
      .update({
        where: { twilioCallSid: callSid },
        data: { transferState: state, transferTo: to },
      })
      .catch((err) =>
        this.logger.warn(`Failed to record transfer state for ${callSid}: ${err.message}`),
      );
  }

  /**
   * TwiML for an inbound call to the Twilio number. Rings the agents' browsers
   * via <Dial><Client>. Called by the phone number's Voice webhook.
   */
  async generateIncomingTwiml(params: Record<string, string>): Promise<string> {
    const response = new VoiceResponse();

    const from = params.From || params.from || '';
    const to = params.To || params.to || '';
    const callSid = params.CallSid || '';

    const lead = await this.findLeadByPhone(from, to);
    // Not a lead: a teammate or a buyer still gets a name on the ring screen,
    // but is never attached to a lead.
    const other = lead ? null : await this.findNonLeadCaller(from);
    // A relative or heir ringing from their own number is named, with the
    // claim they are calling about: ringing as the deceased claimant told the
    // agent nothing about who was actually on the line.
    const callerName = lead
      ? callerDisplayName(
          lead.heirName,
          `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim(),
        )
      : other?.name || '';

    // Without this line a caller showing up as a bare number left nothing in
    // the logs to say whether the lookup ran or what it found.
    this.logger.log(
      `📞 Inbound call ${callSid || '(no sid)'} from ${from || '(no number)'}: ` +
        (lead
          ? `matched lead ${lead.id} (${callerName || 'no name on file'})`
          : other
            ? `matched ${other.kind} ${other.id} (${other.name})`
            : 'no lead, user or partner on file for this number'),
    );

    // Log the inbound call
    if (callSid) {
      try {
        await this.prisma.callLog.upsert({
          where: { twilioCallSid: callSid },
          create: {
            twilioCallSid: callSid,
            leadId: lead?.id || null,
            fromNumber: from,
            toNumber: to,
            status: 'in-progress',
            type: 'twilio_inbound',
            heirId: ((lead as any)?.heirId as string | null) || null,
          },
          update: { status: 'in-progress' },
        });
      } catch (err: any) {
        this.logger.error(`Failed to log inbound call ${callSid}: ${err.message}`);
      }
    }

    // A surplus claimant ringing us back is contact made, whatever happens
    // next on the call. The voicemail's whole job is to produce this. An heir
    // counts too, since the heir is who can sign; a neighbor or relative
    // ringing back is marked on their own row and does not count as the
    // claim being reached.
    if (lead?.id && (lead as any).source === LeadSource.SURPLUS) {
      const heirId = (lead as any).heirId as string | null;
      const heirRole = (lead as any).heirRole as string | null;
      if (heirId) {
        await this.prisma.surplusHeir
          .update({
            where: { id: heirId },
            data: { lastContactedAt: new Date() },
          })
          .catch(() => undefined);
        await this.prisma.surplusHeir
          .updateMany({ where: { id: heirId, contactStatus: 'not_contacted' }, data: { contactStatus: 'contacted' } })
          .catch(() => undefined);
      }
      if (!heirId || heirRole === 'heir') {
        // The claimant's own number reaches them on every claim they hold, not
        // just the one the call was filed on.
        const siblings = heirId ? [] : await this.leadPhones.liveClaimIdsOnNumber(from).catch((): string[] => []);
        await this.prisma.surplusDetail
          .updateMany({
            where: { leadId: { in: Array.from(new Set([lead.id, ...siblings])) }, tappedAt: null },
            data: { tappedAt: new Date() },
          })
          .catch(() => undefined);
      }
      // Anybody on the case ringing us is contact: a New case is Contacted.
      await this.progress?.contacted(lead.id, { heirId, how: 'called us' });
    }

    const apiBase = this.callbackBase();
    // A number with a greeting sends an unanswered call to voicemail. Without
    // a callback base the message could never reach us, so it is not offered.
    const greeting = apiBase ? voicemailGreetingFor(to) : null;

    const identities = await this.ringIdentities();
    if (identities.length === 0) {
      if (greeting) {
        appendVoicemailTwiml(response, greeting, apiBase);
      } else {
        response.say('No agents are available to take your call. Please try again later.');
      }
      return response.toString();
    }

    const recordCalls =
      (this.config.get<string>('TWILIO_RECORD_CALLS') || 'false').toLowerCase() === 'true';

    const dial = response.dial({
      timeout: 25,
      answerOnBridge: true,
      // The voicemail route does the same bookkeeping as /status, then plays
      // the greeting when nobody picked up.
      action: greeting
        ? `${apiBase}/calls/twilio/voicemail`
        : apiBase
          ? `${apiBase}/calls/twilio/status`
          : undefined,
      method: 'POST',
      ...(recordCalls
        ? {
            record: 'record-from-answer-dual' as const,
            recordingStatusCallback: apiBase
              ? `${apiBase}/calls/twilio/recording`
              : undefined,
            recordingStatusCallbackMethod: 'POST' as const,
          }
        : {}),
    });

    // What the iPhone's native ring screen shows. The app sets its CallKit
    // handle template to ${DisplayName}, and the SDK fills that in natively
    // from this parameter, so it must be on every invite: a call without it
    // would ring as the literal text "${DisplayName}".
    const displayName = callerName || (from ? prettyNumber(from) : '') || 'Unknown caller';

    // Ring every agent browser at once; first to answer wins, offline ones no-op.
    for (const identity of identities) {
      const client = dial.client();
      client.identity(identity);
      client.parameter({ name: 'From', value: from });
      client.parameter({ name: 'DisplayName', value: displayName });
      if (callerName) client.parameter({ name: 'callerName', value: callerName });
      if (lead?.id) client.parameter({ name: 'leadId', value: lead.id });
    }

    return response.toString();
  }

  /** Who an inbound call rings, and so who hears about a missed one. */
  async ringIdentities(): Promise<string[]> {
    // Optional explicit allowlist of client identities (userIds) to ring
    const override = this.config.get<string>('TWILIO_INBOUND_RING_IDENTITIES');
    if (override) {
      return override.split(',').map((s) => s.trim()).filter(Boolean);
    }
    // Default: ring all users (single-tenant). Capped as a safety bound.
    // Nobody removed from the team: their browser dialer must not ring.
    const users = await this.prisma.user.findMany({ where: { deactivatedAt: null }, select: { id: true }, take: 20 });
    return users.map((u) => u.id);
  }

  /**
   * Identify an inbound caller. Matches any number on file for the lead, not
   * just Lead.sellerPhone: a seller we reached on a skip-traced second number
   * calls back from that number, and screen-popping "unknown caller" for a lead
   * we are actively working is the same bug as dropping their text. The
   * dialled line decides which company's lead is tried first.
   */
  private async findLeadByPhone(phone: string, dialled?: string) {
    if (!phone) return null;
    const match = await this.leadPhones.findLeadByPhone(phone, dialled);
    if (!match) return null;
    const [lead, heir] = await Promise.all([
      this.prisma.lead.findUnique({
        where: { id: match.leadId },
        select: { id: true, sellerFirstName: true, sellerLastName: true, source: true },
      }),
      match.heirId ? this.heirName(match.heirId) : Promise.resolve(null),
    ]);
    return lead
      ? { ...lead, heirId: match.heirId || null, heirRole: match.heirRole || null, heirName: heir?.name || null }
      : null;
  }

  /** A name on the ring screen is a nicety; a failed lookup must not stop the call ringing. */
  private async heirName(heirId: string): Promise<{ name: string } | null> {
    try {
      return await this.prisma.surplusHeir.findUnique({ where: { id: heirId }, select: { name: true } });
    } catch (err: any) {
      this.logger.warn(`Heir name lookup for ${heirId} failed: ${err.message}`);
      return null;
    }
  }

  /**
   * A caller who is not a lead but is on file: a teammate (User.phone) or a
   * buyer, title company or other partner (Partner.phone). Used only for the
   * name on the ring screen. Both tables are small and their phones are
   * stored however they were typed, so this compares the last ten digits.
   */
  private async findNonLeadCaller(
    phone: string,
  ): Promise<{ kind: 'user' | 'partner'; id: string; name: string } | null> {
    const ten = numberKey(phone);
    if (ten.length !== 10) return null;
    try {
      const [user] = await this.prisma.$queryRaw<
        { id: string; firstName: string; lastName: string }[]
      >`
        SELECT id, "firstName", "lastName" FROM "users"
        WHERE right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = ${ten}
        ORDER BY "createdAt" ASC
        LIMIT 1`;
      if (user) {
        const name = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Teammate';
        return { kind: 'user', id: user.id, name: `${name} (team)` };
      }

      const [partner] = await this.prisma.$queryRaw<
        { id: string; name: string; company: string | null; type: string | null }[]
      >`
        SELECT id, name, company, type FROM "partners"
        WHERE "isActive" = true
          AND right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = ${ten}
        ORDER BY "updatedAt" DESC
        LIMIT 1`;
      if (partner) {
        const tag = partner.company || partner.type || 'partner';
        return { kind: 'partner', id: partner.id, name: `${partner.name} (${tag})` };
      }
    } catch (err: any) {
      // A name on the ring screen is a nicety; the call must still ring.
      this.logger.warn(`Caller lookup for ${phone} failed: ${err.message}`);
    }
    return null;
  }

  /** Status callback (Dial action + per-call status). Updates CallLog by CallSid. */
  async handleStatusCallback(body: Record<string, string>): Promise<void> {
    const callSid = body.CallSid || '';
    if (!callSid) return;

    // Dial action posts DialCallStatus/DialCallDuration; status callbacks post CallStatus
    const rawStatus = body.DialCallStatus || body.CallStatus || '';
    const duration = parseInt(body.DialCallDuration || body.CallDuration || '0', 10);

    const row = await this.prisma.callLog
      .findUnique({ where: { twilioCallSid: callSid }, select: { id: true, type: true, endedReason: true } })
      .catch((): null => null);
    if (row && isInboundCall(row)) {
      await this.recordInboundOutcome(callSid, row, body, duration);
      return;
    }

    const status = STATUS_MAP[rawStatus] || 'in-progress';

    try {
      const result = await this.prisma.callLog.updateMany({
        where: { twilioCallSid: callSid },
        data: {
          status,
          ...(duration ? { duration } : {}),
          ...(rawStatus ? { endedReason: rawStatus } : {}),
        },
      });
      this.logger.log(
        `📞 Status callback ${callSid}: ${rawStatus || '(none)'} -> ${status} (${duration}s), ${result.count} row(s) updated`,
      );
    } catch (err: any) {
      this.logger.error(`Failed to update CallLog ${callSid}: ${err.message}`);
    }
  }

  /**
   * How an inbound call ended. Only the <Dial>'s own status says whether an
   * agent picked up: the parent call's CallStatus is "completed" whether
   * somebody answered or the caller gave up while it rang. So the first dial
   * outcome is kept, a later CallStatus never overwrites it, and a call that
   * ends with no dial outcome at all is a caller who hung up while ringing.
   */
  private async recordInboundOutcome(
    callSid: string,
    row: { id: string; endedReason: string | null },
    body: Record<string, string>,
    duration: number,
  ): Promise<void> {
    if (row.endedReason) {
      this.logger.log(`📞 Status callback ${callSid}: outcome already ${row.endedReason}, kept`);
      return;
    }
    let reason = body.DialCallStatus || '';
    if (!reason) {
      // Ringing and in-progress updates say nothing about how it ended.
      if (!FINAL_CALL_STATUSES.has(body.CallStatus || '')) return;
      reason = 'caller-hangup';
    }
    await this.closeInboundCall(row.id, reason, duration);
  }

  /**
   * Write an inbound call's outcome once. The `endedReason: null` guard makes
   * this safe to race: the Dial action, a per-call status callback and the
   * sweep (on every replica) can all try, and only the first one writes, so a
   * missed call marks the thread exactly once.
   */
  private async closeInboundCall(callLogId: string, reason: string, duration = 0): Promise<void> {
    const status = reason === 'caller-hangup' ? 'completed' : STATUS_MAP[reason] || 'completed';
    try {
      const result = await this.prisma.callLog.updateMany({
        where: { id: callLogId, endedReason: null },
        data: { status, endedReason: reason, ...(duration ? { duration } : {}) },
      });
      this.logger.log(`📞 Inbound call ${callLogId} ended: ${reason} -> ${status} (${duration}s)`);
      if (result.count && MISSED_DIAL_OUTCOMES.has(reason)) await this.noteMissedCall(callLogId);
    } catch (err: any) {
      this.logger.error(`Failed to close inbound CallLog ${callLogId}: ${err.message}`);
    }
  }

  /**
   * A missed call from somebody on file is the newest unread item on their
   * lead's thread, the same as a text from them would be. Without this a
   * caller who rang and hung up left no trace anywhere anyone looks. A
   * voicemail left after the greeting overwrites this preview with its own.
   * A missed call from an unknown number has no thread; it waits in the
   * inbox's list of calls from numbers not on file.
   */
  private async noteMissedCall(callLogId: string): Promise<void> {
    const call = await this.prisma.callLog.findUnique({
      where: { id: callLogId },
      select: { leadId: true, fromNumber: true, heir: { select: { name: true } } },
    });
    if (!call?.leadId) return;
    const who = call.heir?.name || '';
    const num = call.fromNumber ? prettyNumber(call.fromNumber) : '';
    const preview = who && num ? `Missed call from ${who} at ${num}` : `Missed call from ${who || num || 'this lead'}`;
    await this.prisma.lead
      .update({
        where: { id: call.leadId },
        data: {
          lastMessageAt: new Date(),
          lastMessagePreview: preview.slice(0, 160),
          lastMessageDirection: 'INBOUND',
          threadUnread: true,
        },
      })
      .catch((err) => this.logger.warn(`Missed call on ${call.leadId} not put on the thread: ${err.message}`));
  }

  /**
   * Close out inbound calls that never got an outcome: the caller hung up
   * while it rang and Twilio sent nothing to say so. Looks back two days so a
   * restart does not strand any, and no further so old rows are left alone.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweepStuckInboundCalls(): Promise<number> {
    const now = Date.now();
    const stuck = await this.prisma.callLog
      .findMany({
        where: {
          type: 'twilio_inbound',
          status: 'in-progress',
          endedReason: null,
          voicemail: false,
          createdAt: { lt: new Date(now - STUCK_INBOUND_MS), gt: new Date(now - 2 * 24 * 60 * 60 * 1000) },
        },
        select: { id: true },
        take: 100,
      })
      .catch((err) => {
        this.logger.warn(`Stuck inbound call sweep failed: ${err.message}`);
        return [] as { id: string }[];
      });
    for (const row of stuck) await this.closeInboundCall(row.id, 'caller-hangup');
    if (stuck.length) this.logger.log(`📞 Closed ${stuck.length} inbound call(s) that rang out with no outcome`);
    return stuck.length;
  }

  /**
   * Recording callback. Stores a playback proxy URL on the CallLog, then kicks
   * off transcription + CAMP extraction in the background.
   */
  async handleRecordingCallback(body: Record<string, string>): Promise<void> {
    const callSid = body.CallSid || '';
    const recordingSid = body.RecordingSid || '';
    const recordingStatus = body.RecordingStatus || 'completed';
    if (!callSid || !recordingSid) return;
    if (recordingStatus !== 'completed') return; // only act on the final recording

    const proxyUrl = this.recordingPlaybackUrl(recordingSid, body.RecordingUrl);

    try {
      await this.prisma.callLog.updateMany({
        where: { twilioCallSid: callSid },
        data: { recordingUrl: proxyUrl },
      });
      this.logger.log(`🎙️  Recording stored for ${callSid} (recordingSid=${recordingSid})`);
    } catch (err: any) {
      this.logger.error(`Failed to store recording for ${callSid}: ${err.message}`);
    }

    // Transcribe + extract CAMP in the background (best-effort, never blocks)
    setImmediate(() => {
      this.transcribeAndExtract(callSid, recordingSid).catch((err) =>
        this.logger.error(`Transcription failed for ${callSid}: ${err.message}`),
      );
    });
  }

  /**
   * Where the browser plays a recording from. The raw Twilio media URL needs
   * account auth to fetch, so we store a proxy URL the browser <audio> can hit;
   * the proxy streams it with our credentials.
   */
  recordingPlaybackUrl(recordingSid: string, rawUrl?: string): string {
    const base = this.callbackBase();
    return base ? `${base}/calls/twilio/recording-media/${recordingSid}` : `${rawUrl}.mp3`;
  }

  /**
   * The words on a Twilio recording, via OpenAI Whisper. Null when
   * transcription is not configured or Twilio or OpenAI answers with an error.
   */
  async transcribeRecording(recordingSid: string): Promise<string | null> {
    const openaiKey = this.config.get<string>('OPENAI_API_KEY');
    if (!openaiKey) {
      this.logger.warn('OPENAI_API_KEY not set, skipping Twilio call transcription');
      return null;
    }

    const accountSid = this.config.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.config.get<string>('TWILIO_AUTH_TOKEN');
    if (!accountSid || !authToken) return null;

    // Pull the audio from Twilio (account-authenticated)
    const mediaUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;
    const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const audioRes = await fetch(mediaUrl, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!audioRes.ok) {
      this.logger.warn(`Could not fetch recording ${recordingSid}: ${audioRes.status}`);
      return null;
    }
    const audioBuffer = Buffer.from(await audioRes.arrayBuffer());

    // OpenAI Whisper transcription (multipart upload)
    const form = new FormData();
    form.append('file', new Blob([audioBuffer], { type: 'audio/mpeg' }), `${recordingSid}.mp3`);
    form.append('model', 'whisper-1');
    const trRes = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${openaiKey}` },
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    if (!trRes.ok) {
      this.logger.warn(`Whisper transcription failed (${trRes.status}): ${await trRes.text()}`);
      return null;
    }
    const { text } = (await trRes.json()) as { text: string };
    return text?.trim() || null;
  }

  /** Fetch the recording, transcribe via OpenAI, store it, and run CAMP extraction. */
  private async transcribeAndExtract(callSid: string, recordingSid: string): Promise<void> {
    const text = await this.transcribeRecording(recordingSid);
    if (!text) return;

    const call = await this.prisma.callLog.findUnique({
      where: { twilioCallSid: callSid },
      select: { id: true, leadId: true },
    });
    if (!call) return;

    await this.prisma.callLog.update({
      where: { id: call.id },
      data: { transcript: text },
    });
    this.logger.log(`📝 Transcribed ${callSid} (${text.length} chars)`);

    // Reuse the existing CAMP extraction, which is written for a property
    // seller. A surplus claimant is not selling anything: run through it, the
    // extractor invents an asking price and a timeline and can move the
    // lead's status, so surplus calls keep the transcript and skip it.
    if (call.leadId) {
      const owner = await this.prisma.lead.findUnique({ where: { id: call.leadId }, select: { source: true } });
      if (owner?.source === LeadSource.SURPLUS) {
        this.logger.log(`Surplus call ${callSid}: transcript kept, CAMP extraction skipped`);
      } else {
        await this.callsService.processCallTranscript(call.leadId, text);
      }
    }
  }

  /** Stream a Twilio recording through our credentials so the browser can play it. */
  async fetchRecordingMedia(
    recordingSid: string,
  ): Promise<{ buffer: Buffer; contentType: string } | null> {
    const accountSid = this.config.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.config.get<string>('TWILIO_AUTH_TOKEN');
    if (!accountSid || !authToken || !recordingSid) return null;

    const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;
    const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
    const res = await fetch(url, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      this.logger.warn(`Recording media fetch failed for ${recordingSid}: ${res.status}`);
      return null;
    }
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'audio/mpeg',
    };
  }

  /**
   * Post-call disposition from the agent (Voicemail, Follow Up, Not Interested, ...).
   * Keyed by the browser leg's CallSid, which is what the client knows.
   *
   * On a surplus lead the client also sends the recovery-process outcome, the
   * objection heard, and a follow-up date. The date becomes a Task, which is
   * what the course's rule ("no follow-up without a date") turns into here:
   * the summary screen refuses to close without one, and this is where it
   * lands so the reminder cron and the lead page both see it.
   */
  async setDisposition(
    callSid: string,
    input: CallDispositionInput,
    userId?: string,
  ): Promise<void> {
    if (!callSid) return;
    const notes = (input.notes || '').trim();
    const outcome = surplusOutcomeOf(input.outcome);
    const objection = surplusObjectionOf(input.objection);
    const followUpAt = input.followUpAt ? new Date(input.followUpAt) : null;
    if (followUpAt && Number.isNaN(followUpAt.getTime())) {
      throw new BadRequestException('The follow-up date could not be read.');
    }
    if (input.outcome && !outcome) {
      throw new BadRequestException('That call outcome is not one the surplus pipeline knows.');
    }
    if (outcome && surplusFollowUpRule(outcome) === 'required' && !followUpAt) {
      throw new BadRequestException(
        `${SURPLUS_CALL_OUTCOME_LABEL[outcome]} needs a follow-up date before the call can be closed.`,
      );
    }

    const log = await this.prisma.callLog.findUnique({
      where: { twilioCallSid: callSid },
      select: {
        id: true,
        leadId: true,
        toNumber: true,
        heirId: true,
        lead: {
          select: {
            id: true,
            source: true,
            sellerFirstName: true,
            sellerLastName: true,
            surplusDetail: { select: { id: true, stage: true, doNotCall: true } },
          },
        },
      },
    });

    await this.prisma.callLog.updateMany({
      where: { twilioCallSid: callSid },
      data: {
        disposition: input.disposition,
        ...(notes ? { summary: notes } : {}),
        ...(outcome ? { outcome } : {}),
        ...(objection ? { objection } : {}),
        ...(input.scriptVersion ? { scriptVersion: input.scriptVersion } : {}),
        ...(input.voicemailVersion ? { voicemailVersion: input.voicemailVersion } : {}),
        ...(followUpAt ? { followUpAt } : {}),
      },
    });

    const lead = log?.lead;
    if (!log?.leadId || !lead) return;
    // Saving the outcome is a touch too: an unowned case goes to whoever did.
    await this.progress?.owned(lead.id, userId, 'first call outcome');
    // The person the call rang: stamped on the log when it was dialled, and
    // looked up from the number for a call logged before that was recorded.
    let personId =
      log.heirId ||
      (lead.source === LeadSource.SURPLUS && log.toNumber
        ? await this.leadPhones.heirIdForNumber(lead.id, log.toNumber).catch(() => null)
        : null);
    // The caller said who picked up. If that is not whose row the number is
    // on, the number moves to them and this call is filed under them too.
    if (input.answeredBy && lead.source === LeadSource.SURPLUS && log.toNumber && this.numbers) {
      const wanted = 'heirId' in input.answeredBy ? input.answeredBy.heirId : 'claimant' in input.answeredBy ? null : undefined;
      if (wanted === undefined || wanted !== personId) {
        const moved = await this.numbers.reassign({
          leadId: lead.id,
          number: log.toNumber,
          to: input.answeredBy,
          userId: userId || null,
        });
        personId = moved.heirId;
        await this.prisma.callLog.updateMany({ where: { twilioCallSid: callSid }, data: { heirId: personId } });
      }
    }
    const person = personId
      ? await this.prisma.surplusHeir.findUnique({ where: { id: personId }, select: { name: true } }).catch(() => null)
      : null;
    const name =
      person?.name || `${lead.sellerFirstName || ''} ${lead.sellerLastName || ''}`.trim() || 'the claimant';

    // The outcome goes on the timeline as its own event, beside the CALL_PLACED
    // the dial wrote, so reading the thread says what happened and not only
    // that a number was rung.
    if (outcome) {
      const bits = [SURPLUS_CALL_OUTCOME_LABEL[outcome]];
      if (objection) bits.push(`objection: ${SURPLUS_OBJECTION_LABEL[objection]}`);
      await this.prisma.activity.create({
        data: {
          leadId: log.leadId,
          userId: userId || undefined,
          type: 'CALL_OUTCOME',
          description: `Call outcome: ${bits.join(', ')}${notes ? `. ${notes}` : ''}`,
          metadata: {
            callSid,
            to: log.toNumber,
            heirId: personId,
            outcome,
            objection,
            followUpAt: followUpAt ? followUpAt.toISOString() : null,
          },
        },
      });
    }

    if (followUpAt) {
      const title = followUpTitle(outcome, name);
      await this.prisma.task.create({
        data: {
          leadId: log.leadId,
          userId: userId || undefined,
          title,
          description: notes || undefined,
          dueDate: followUpAt,
          heirId: personId,
        },
      });
      await this.prisma.activity.create({
        data: {
          leadId: log.leadId,
          userId: userId || undefined,
          type: 'TASK_CREATED',
          description: `Task created: ${title}`,
          metadata: { title, dueDate: followUpAt.toISOString(), callSid },
        },
      });
    }

    // Two outcomes change the file itself. "Do not call" is a legal
    // instruction and takes effect on the record, not in somebody's notes.
    // Reaching the claimant is what Contacted means, so a New file moves.
    const detail = lead.source === LeadSource.SURPLUS ? lead.surplusDetail : null;

    // The claimant themselves picked up: the file is Tapped. A relative
    // passing a message is progress but not contact with the person who can
    // sign, so it does not count here.
    if (detail && outcome && surplusCallConnected(outcome) && outcome !== SurplusCallOutcome.SPOKE_RELATIVE) {
      await this.prisma.surplusDetail.updateMany({
        where: { id: detail.id, tappedAt: null },
        data: { tappedAt: new Date() },
      });
      // Talking to the claimant is an update to the claimant. Every time.
      await this.prisma.surplusDetail.update({
        where: { id: detail.id },
        data: { lastClaimantUpdateAt: new Date() },
      });
    }
    // A wrong or dead number is marked bad where it was dialled, whoever on
    // the case holds it, so it stops counting as a way to reach anybody and
    // nobody rings it again. The flag shows beside the number and can be
    // cleared in Edit contacts.
    if (
      lead.source === LeadSource.SURPLUS &&
      log.toNumber &&
      (outcome === SurplusCallOutcome.WRONG_NUMBER || outcome === SurplusCallOutcome.DISCONNECTED)
    ) {
      await this.leadPhones
        .flagContact(lead.id, log.toNumber, true)
        .catch((err: any) => this.logger.warn(`Could not mark ${log.toNumber} bad on ${lead.id}: ${err.message}`));
    }

    // Somebody on the case picked up and talked: that person is reached,
    // marked on their own row the way their reply would be.
    if (personId && outcome && surplusCallConnected(outcome)) {
      await this.prisma.surplusHeir
        .update({ where: { id: personId }, data: { lastContactedAt: new Date() } })
        .catch(() => undefined);
      await this.prisma.surplusHeir
        .updateMany({ where: { id: personId, contactStatus: 'not_contacted' }, data: { contactStatus: 'contacted' } })
        .catch(() => undefined);
    }

    // A number held by a person on the case (a son, a neighbor) opts out that
    // person, the same as their STOP does: the son asking not to be called is
    // not the claimant asking it.
    const heirId = detail && outcome === SurplusCallOutcome.DO_NOT_CALL ? personId : null;
    // Both go through the one opt-out, so the claimant's drips end too (they
    // used to keep running after a Do not call on the phone).
    if (heirId) {
      await this.optOutService.optOutHeir(heirId, { source: 'call', reason: 'Do not call call outcome', userId });
    } else if (detail && outcome === SurplusCallOutcome.DO_NOT_CALL) {
      await this.optOutService.optOutLead(lead.id, { source: 'call', reason: 'Do not call call outcome', userId });
    } else if (detail && outcome && surplusCallConnected(outcome)) {
      // Somebody on the case picked up: a New case is Contacted, and the
      // letter follow-up waiting on that person is done. A "no" from the
      // person who can sign closes the case with the reason, so Closed stops
      // reading zero; a relative's no is passed along, not acted on.
      const closed = await this.progress?.closedByOutcome(lead.id, outcome, {
        heirId: personId,
        userId,
        note: notes || null,
      });
      if (!closed) {
        await this.progress?.contacted(lead.id, {
          heirId: personId,
          userId,
          how: `picked up (${SURPLUS_CALL_OUTCOME_LABEL[outcome].toLowerCase()})`,
        });
      }
      // The first yes or maybe in a county: the clerk's five questions and
      // the practice run have to happen before the signature it leads to.
      if (!closed && isCountyPrepOutcome(outcome) && (!personId || outcome === SurplusCallOutcome.SPOKE_CLAIMANT)) {
        await this.progress?.countyPrep(lead.id, {
          userId,
          how: `${SURPLUS_CALL_OUTCOME_LABEL[outcome].toLowerCase()} on the phone`,
        });
      }
    }
  }

  /**
   * Recent calls for the dialer "Recents" tab, both directions. Each row says
   * who the other end was (the person on a surplus case when it was not the
   * claimant), their number, and whether an inbound call was missed.
   */
  async recentCalls(limit = 25) {
    const rows = await this.prisma.callLog.findMany({
      where: { type: { in: ['twilio_browser', 'twilio_inbound'] } },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      include: {
        lead: {
          select: {
            id: true,
            sellerFirstName: true,
            sellerLastName: true,
            sellerPhone: true,
          },
        },
        heir: { select: { id: true, name: true, role: true, relationship: true } },
      },
    });
    const now = new Date();
    return rows.map((c) => {
      const inbound = isInboundCall(c);
      const leadName = c.lead ? `${c.lead.sellerFirstName || ''} ${c.lead.sellerLastName || ''}`.trim() : '';
      return {
        ...c,
        direction: inbound ? 'INBOUND' : 'OUTBOUND',
        callResult: callOutcome(c, now),
        /** The other end of the call: who rang us, or who we rang. */
        number: (inbound ? c.fromNumber : c.toNumber) || null,
        personName: c.heir?.name || null,
        displayName: callerDisplayName(c.heir?.name, leadName) || null,
      };
    });
  }

  /** Recent voicemails on every line, matched to a lead or not, for the dialer. */
  async recentVoicemails(limit = 30) {
    const rows = await this.prisma.callLog.findMany({
      where: { voicemail: true },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      select: {
        id: true,
        fromNumber: true,
        toNumber: true,
        createdAt: true,
        duration: true,
        recordingUrl: true,
        transcript: true,
        lead: { select: { id: true, sellerFirstName: true, sellerLastName: true } },
        heir: { select: { id: true, name: true } },
      },
    });
    return rows.map((v) => {
      const leadName = v.lead ? `${v.lead.sellerFirstName || ''} ${v.lead.sellerLastName || ''}`.trim() : '';
      return { ...v, displayName: callerDisplayName(v.heir?.name, leadName) || null };
    });
  }
}

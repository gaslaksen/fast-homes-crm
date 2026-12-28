import { Controller, Get, Post, Body, Param, Query } from '@nestjs/common';
import { MessagesService } from './messages.service';
import { PhoneNumbersService, numberKey } from '../phone-numbers/phone-numbers.service';
import { LeadPhonesService } from '../phone-numbers/lead-phones.service';

@Controller('leads/:leadId/messages')
export class MessagesController {
  constructor(
    private messagesService: MessagesService,
    private phoneNumbers: PhoneNumbersService,
    private leadPhones: LeadPhonesService,
  ) {}

  @Get()
  async getMessages(@Param('leadId') leadId: string) {
    return this.messagesService.getMessages(leadId);
  }

  @Post('draft')
  async draftMessage(
    @Param('leadId') leadId: string,
    @Body() body: { context?: string },
  ) {
    return this.messagesService.generateDrafts(leadId, body.context);
  }

  @Post('send')
  async sendMessage(
    @Param('leadId') leadId: string,
    @Body() body: { message: string; userId?: string; from?: string; to?: string },
  ) {
    return this.messagesService.sendMessage(leadId, body.message, body.userId, body.from, body.to);
  }

  /**
   * Numbers the composer may send this lead from (only its own brand's, see
   * PhoneNumbersService.resolveForLead), plus which one is preselected.
   * `lastUsed` marks the number already on this thread, `isDefault` the org
   * fallback, mirroring the badges in the picker.
   *
   * `email` is the address a message from `userId` would send from. It is not
   * a choice like the numbers are, it is a statement: the brand comes off the
   * lead, so a surplus thread sends as Dig Deeper whoever is typing. Null when
   * no user was supplied or the lookup failed.
   */
  @Get('from-options')
  async getFromOptions(
    @Param('leadId') leadId: string,
    @Query('userId') userId?: string,
  ) {
    const [{ numbers }, sticky, selected, email] = await Promise.all([
      // Only the lead's own brand's numbers: the send would refuse the others.
      this.phoneNumbers.smsNumbersForLead(leadId),
      this.phoneNumbers.stickyNumberFor(leadId),
      this.phoneNumbers.resolveForLead(leadId),
      this.messagesService.getEmailSendIdentity(leadId, userId),
    ]);
    return {
      selected,
      email,
      numbers: numbers.map((n) => ({
        number: n.number,
        label: n.label,
        isDefault: n.isDefault,
        lastUsed: !!sticky && numberKey(sticky) === numberKey(n.number),
      })),
    };
  }

  /**
   * The seller's own numbers, and which one the composer should preselect.
   * Blocked numbers stay in the list with their reason, so the picker can
   * show why they cannot be used.
   * Skip trace attaches up to four, so the picker needs the whole set plus the
   * line type, which is what tells an agent a text will land at all.
   */
  @Get('to-options')
  async getToOptions(@Param('leadId') leadId: string, @Query('person') person?: string) {
    // `person` is whose conversation is showing: 'claimant', a case person's
    // id, or nothing for Everyone. The default is that person's own number.
    // 'last' is a thread that mixes everyone (the Inbox): whoever wrote last.
    if (person === 'last') {
      const [numbers, reply] = await Promise.all([
        this.leadPhones.listForLead(leadId),
        this.leadPhones.replyToFor(leadId),
      ]);
      return { ...reply, numbers };
    }
    const [numbers, selected] = await Promise.all([
      this.leadPhones.listForLead(leadId),
      this.leadPhones.defaultToFor(leadId, person || null),
    ]);
    return { selected, numbers };
  }

  @Get('emails')
  async getEmails(@Param('leadId') leadId: string) {
    return this.messagesService.getEmails(leadId);
  }

  @Post('emails/send')
  async sendEmailReply(
    @Param('leadId') leadId: string,
    @Body()
    body: {
      userId: string;
      subject?: string;
      body?: string;
      bodyHtml?: string;
      to?: string;
      inReplyToEmailId?: string;
    },
  ) {
    return this.messagesService.sendEmailReply(leadId, body.userId, {
      subject: body.subject,
      body: body.body,
      bodyHtml: body.bodyHtml,
      to: body.to,
      inReplyToEmailId: body.inReplyToEmailId,
    });
  }

  @Post('rescore')
  async rescoreLead(
    @Param('leadId') leadId: string,
    @Body() body: { userId?: string },
  ) {
    return this.messagesService.rescoreLead(leadId, body.userId);
  }

  @Post('simulate-reply')
  async simulateReply(
    @Param('leadId') leadId: string,
    @Body() body: { message: string },
  ) {
    return this.messagesService.simulateReply(leadId, body.message);
  }
}

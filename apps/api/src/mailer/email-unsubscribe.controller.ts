import {
  Controller,
  Get,
  Post,
  Query,
  Res,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from './mailer.service';
import { Brand } from '../common/company.constants';
import { BrandsService } from '../companies/brands.service';
import { Public } from '../auth/public.decorator';
import { OptOutService } from '../opt-out/opt-out.service';

/**
 * Public (no auth) endpoints that honor the `List-Unsubscribe` /
 * `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers on outbound email.
 *
 * GET  /email/unsubscribe?token=...  — human click from the email footer;
 *                                       returns a small HTML confirmation page
 * POST /email/unsubscribe?token=...  — one-click; returns 200 JSON
 *
 * Both share the same idempotent opt-out through OptOutService: the person
 * the link names (the claimant, or one person on a surplus case) is opted out
 * and their drips end.
 */
@Public()
@Controller('email/unsubscribe')
export class EmailUnsubscribeController {
  private readonly logger = new Logger(EmailUnsubscribeController.name);

  constructor(
    private prisma: PrismaService,
    private mailerService: MailerService,
    private optOut: OptOutService,
    private brands: BrandsService,
  ) {}

  @Get()
  async unsubscribeGet(@Query('token') token: string, @Res() res: Response) {
    const result = await this.processUnsubscribe(token);
    res.status(result.ok ? 200 : 400).type('html').send(this.renderPage(result));
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  async unsubscribePost(@Query('token') token: string) {
    const result = await this.processUnsubscribe(token);
    return { ok: result.ok, message: result.message };
  }

  private async processUnsubscribe(
    token: string,
  ): Promise<{ ok: boolean; message: string; brand: Brand | null }> {
    const who = this.mailerService.verifyUnsubscribeToken(token || '');
    if (!who) {
      this.logger.warn(`Unsubscribe rejected: invalid token`);
      // No lead, so no company to name. The page shows none rather than
      // guessing one the reader never heard from.
      return { ok: false, message: 'Invalid or expired unsubscribe link.', brand: null };
    }

    const { leadId, heirId } = who;
    const lead = await this.prisma.lead.findUnique({
      where: { id: leadId },
      select: { id: true, sellerEmail: true, source: true, organizationId: true },
    });
    if (!lead) {
      this.logger.warn(`Unsubscribe rejected: lead ${leadId} not found`);
      return { ok: false, message: 'Lead not found.', brand: null };
    }

    // The page must name the same company the email did, or the seller lands
    // on an unsubscribe confirmation from a business they never heard from.
    const brand = await this.brands.forLead(lead);

    // A person on a surplus case (a son, a neighbor) unsubscribes themselves.
    // The claimant's opt-out is likewise the claimant's alone: everyone else
    // on the case stays reachable. Both go through the one opt-out, so the
    // file is marked too and letters and call queues stop with the drips.
    if (heirId) {
      const heir = await this.prisma.surplusHeir.findFirst({
        where: { id: heirId, surplusDetail: { leadId } },
        select: { id: true },
      });
      if (heir) {
        await this.optOut.optOutHeir(heir.id, { source: 'email', reason: 'Email unsubscribe link' });
        return { ok: true, message: "You've been unsubscribed. We won't contact you again.", brand };
      }
      // The person was removed from the case since the email went out. Fall
      // through and honour the click against the lead, the safe direction.
    }

    const result = await this.optOut.optOutLead(leadId, { source: 'email', reason: 'Email unsubscribe link' });
    this.logger.log(
      `📭 Unsubscribed lead ${leadId} (${lead.sellerEmail || 'no email'}): ${result.enrollmentsEnded} enrollment(s) opted out`,
    );

    return {
      ok: true,
      message: "You've been unsubscribed. We won't contact you again.",
      brand,
    };
  }

  private renderPage({ ok, message, brand }: { ok: boolean; message: string; brand: Brand | null }): string {
    const title = ok ? 'Unsubscribed' : 'Something went wrong';
    const color = ok ? '#0a7d30' : '#b42318';
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<div style="max-width:520px;margin:80px auto;padding:32px 28px;background:#ffffff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,0.08);text-align:center;">
  <div style="font-size:20px;font-weight:600;color:${color};margin-bottom:12px;">${title}</div>
  <div style="font-size:15px;color:#444;line-height:1.5;">${message}</div>
  ${brand ? `<div style="margin-top:24px;font-size:13px;color:#888;">
    ${brand.companyName}${brand.phone ? ` &middot; ${brand.phone}` : ''}
  </div>` : ''}
</div>
</body>
</html>`;
  }
}

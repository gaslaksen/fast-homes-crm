import { Module } from '@nestjs/common';
import { WebhooksController } from './webhooks.controller';
import { SlackLeadService } from './slack-lead.service';
import { InvestorFuseService } from './investorfuse.service';
import { EmailEventsService } from './email-events.service';
import { LeadsModule } from '../leads/leads.module';
import { MessagesModule } from '../messages/messages.module';
import { DripModule } from '../drip/drip.module';
import { CompsModule } from '../comps/comps.module';
import { CallsModule } from '../calls/calls.module';
import { PhotosModule } from '../photos/photos.module';
import { CampaignsModule } from '../campaigns/campaigns.module';
import { PhoneNumbersModule } from '../phone-numbers/phone-numbers.module';

@Module({
  imports: [LeadsModule, MessagesModule, DripModule, CompsModule, CallsModule, PhotosModule, CampaignsModule, PhoneNumbersModule],
  controllers: [WebhooksController],
  providers: [SlackLeadService, InvestorFuseService, EmailEventsService],
})
export class WebhooksModule {}

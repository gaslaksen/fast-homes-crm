import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { OptOutModule } from './opt-out/opt-out.module';
import { SendHoursModule } from './send-hours/send-hours.module';
import { TextReachModule } from './text-reach/text-reach.module';
import { CronLockModule } from './common/cron-lock.module';
import { LeadsModule } from './leads/leads.module';
import { MessagesModule } from './messages/messages.module';
import { CompsModule } from './comps/comps.module';
import { ScoringModule } from './scoring/scoring.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { DashboardModule } from './dashboard/dashboard.module';
import { DripModule } from './drip/drip.module';
import { SettingsModule } from './settings/settings.module';
import { PhotosModule } from './photos/photos.module';
import { PipelineModule } from './pipeline/pipeline.module';
import { VapiModule } from './vapi/vapi.module';
import { CallsModule } from './calls/calls.module';
import { MailerModule } from './mailer/mailer.module';
import { BoldSignModule } from './boldsign/boldsign.module';
import { CampaignsModule } from './campaigns/campaigns.module';
import { DealSearchModule } from './deal-search/deal-search.module';
import { PartnersModule } from './partners/partners.module';
import { RemindersModule } from './reminders/reminders.module';
import { ActionsModule } from './actions/actions.module';
import { DispositionModule } from './disposition/disposition.module';
import { DealsModule } from './deals/deals.module';
import { AiCompCurationModule } from './ai-comp-curation/ai-comp-curation.module';
import { AiArvCalculationModule } from './ai-arv-calculation/ai-arv-calculation.module';
import { PropertyLookupsModule } from './property-lookups/property-lookups.module';
import { InboxModule } from './inbox/inbox.module';
import { ExternalConversationsModule } from './external-conversations/external-conversations.module';
import { PushModule } from './push/push.module';
import { ForeclosuresModule } from './foreclosures/foreclosures.module';
import { ProbateModule } from './probate/probate.module';
import { TaxSalesModule } from './tax-sales/tax-sales.module';
import { SurplusModule } from './surplus/surplus.module';
import { DigestModule } from './digest/digest.module';
import { WebInquiriesModule } from './web-inquiries/web-inquiries.module';
import { CompaniesModule } from './companies/companies.module';
import { AuditModule } from './audit/audit.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    OptOutModule,
    SendHoursModule,
    TextReachModule,
    CronLockModule,
    AuthModule,
    LeadsModule,
    MessagesModule,
    CompsModule,
    ScoringModule,
    WebhooksModule,
    DashboardModule,
    DripModule,
    SettingsModule,
    PhotosModule,
    PipelineModule,
    VapiModule,
    CallsModule,
    MailerModule,
    BoldSignModule,
    CampaignsModule,
    DealSearchModule,
    PartnersModule,
    RemindersModule,
    ActionsModule,
    DispositionModule,
    DealsModule,
    AiCompCurationModule,
    AiArvCalculationModule,
    PropertyLookupsModule,
    InboxModule,
    ExternalConversationsModule,
    PushModule,
    ForeclosuresModule,
    ProbateModule,
    TaxSalesModule,
    SurplusModule,
    DigestModule,
    WebInquiriesModule,
    CompaniesModule,
    AuditModule,
  ],
  // Every route needs a verified token unless it is marked @Public().
  providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
})
export class AppModule {}

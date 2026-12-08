import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Body,
  Param,
  Headers,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DripService } from '../drip/drip.service';
import { ScoringService } from '../scoring/scoring.service';
import { ConfigService } from '@nestjs/config';
import { UpdateDripDto } from './update-drip.dto';
import { CreateAiPromptDto, UpdateAiPromptDto } from './ai-prompt.dto';
import { UpdateComplianceDto } from './update-compliance.dto';
import { ComplianceService } from '../messages/compliance.service';
import { PhoneNumbersService } from '../phone-numbers/phone-numbers.service';
import * as jwt from 'jsonwebtoken';
import { Audited } from '../audit/audited.decorator';

const numberRow = (prisma: PrismaService, id?: string) =>
  id ? prisma.phoneNumber.findUnique({ where: { id } }) : Promise.resolve(null);
const promptRow = (prisma: PrismaService, id?: string) =>
  id ? prisma.aiPrompt.findUnique({ where: { id } }) : Promise.resolve(null);

@Controller('settings')
export class SettingsController {
  constructor(
    private prisma: PrismaService,
    private dripService: DripService,
    private scoringService: ScoringService,
    private config: ConfigService,
    private complianceService: ComplianceService,
    private phoneNumbers: PhoneNumbersService,
  ) {}

  private getUser(authHeader: string) {
    const token = authHeader?.replace('Bearer ', '');
    if (!token) throw new UnauthorizedException('No token');
    try {
      return jwt.verify(token, this.config.get('JWT_SECRET') || 'dev-secret-key') as any;
    } catch {
      throw new UnauthorizedException('Invalid token');
    }
  }

  // ─── Profile ──────────────────────────────────────────

  @Get('profile')
  async getProfile(@Headers('authorization') authHeader: string) {
    const decoded = this.getUser(authHeader);
    const user = await this.prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true, email: true, firstName: true, lastName: true,
        role: true, phone: true, title: true, avatarUrl: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  @Patch('profile')
  async updateProfile(
    @Headers('authorization') authHeader: string,
    @Body() body: { firstName?: string; lastName?: string; avatarUrl?: string },
  ) {
    const decoded = this.getUser(authHeader);
    const data: any = {};
    if (body.firstName !== undefined) data.firstName = body.firstName;
    if (body.lastName !== undefined) data.lastName = body.lastName;
    if (body.avatarUrl !== undefined) data.avatarUrl = body.avatarUrl || null;
    return this.prisma.user.update({
      where: { id: decoded.userId },
      data,
      select: {
        id: true, email: true, firstName: true, lastName: true,
        role: true, phone: true, title: true, avatarUrl: true,
      },
    });
  }

  @Post('profile/avatar')
  async uploadAvatar(
    @Headers('authorization') authHeader: string,
    @Body() body: { base64: string },
  ) {
    const decoded = this.getUser(authHeader);
    if (!body.base64) throw new UnauthorizedException('No image data');
    // Store as data URL directly
    const avatarUrl = body.base64.startsWith('data:') ? body.base64 : `data:image/png;base64,${body.base64}`;
    return this.prisma.user.update({
      where: { id: decoded.userId },
      data: { avatarUrl },
      select: { id: true, avatarUrl: true },
    });
  }

  // ─── Phone Numbers ──────────────────────────────────
  // The org's sending numbers. Shared by the dialer's caller-ID picker and the
  // SMS composer's From picker, so both channels stay in step.

  @Get('phone-numbers')
  async listPhoneNumbers() {
    return this.phoneNumbers.list({ includeInactive: true });
  }

  @Audited({
    action: 'phone_number.create',
    area: 'settings',
    summary: (c) => `Phone number ${c.result?.number || c.body?.number || ''} added`,
    target: (c) => ({ type: 'phone_number', id: c.result?.id, label: c.result?.number || c.body?.number }),
  })
  @Post('phone-numbers')
  async addPhoneNumber(
    @Body() body: { number: string; label?: string; smsEnabled?: boolean; voiceEnabled?: boolean; isDefault?: boolean; brandId?: string | null },
  ) {
    return this.phoneNumbers.create(body);
  }

  @Audited({
    action: 'phone_number.update',
    area: 'settings',
    load: (prisma, req) => numberRow(prisma, req.params?.id),
    summary: (c) => `Phone number ${c.after?.number || c.before?.number || ''} edited`,
    target: (c) => ({ type: 'phone_number', id: c.params.id, label: c.after?.number || c.before?.number }),
  })
  @Patch('phone-numbers/:id')
  async updatePhoneNumber(@Param('id') id: string, @Body() body: any) {
    return this.phoneNumbers.update(id, body);
  }

  @Audited({
    action: 'phone_number.delete',
    area: 'settings',
    load: (prisma, req) => numberRow(prisma, req.params?.id),
    summary: (c) => `Phone number ${c.before?.number || ''} removed`,
    target: (c) => ({ type: 'phone_number', id: c.params.id, label: c.before?.number }),
  })
  @Delete('phone-numbers/:id')
  async deletePhoneNumber(@Param('id') id: string) {
    return this.phoneNumbers.remove(id);
  }

  // ─── Messaging Compliance ───────────────────────────
  // Sender ID + opt-out language appended to outbound SMS. Twilio adds neither
  // on its own, so these settings are what keeps outbound texts compliant.

  @Get('compliance')
  async getCompliance() {
    return this.complianceService.get();
  }

  @Audited({
    action: 'compliance.update',
    area: 'settings',
    load: (prisma) => prisma.messagingCompliance.findUnique({ where: { id: 'default' } }),
    summary: () => 'Messaging compliance settings changed',
  })
  @Patch('compliance')
  async updateCompliance(@Body() body: UpdateComplianceDto) {
    return this.complianceService.update(body);
  }

  // ─── Drip Settings ──────────────────────────────────

  @Get('drip')
  async getDrip() {
    return this.prisma.dripSettings.upsert({
      where: { id: 'default' },
      create: {},
      update: {},
    });
  }

  @Audited({
    action: 'drip_settings.update',
    area: 'settings',
    load: (prisma) => prisma.dripSettings.findUnique({ where: { id: 'default' } }),
    summary: () => 'Drip settings changed',
  })
  @Patch('drip')
  async updateDrip(@Body() body: UpdateDripDto) {
    return this.prisma.dripSettings.upsert({
      where: { id: 'default' },
      create: { ...body },
      update: { ...body },
    });
  }

  @Post('drip/demo-lead')
  async createDemoLead() {
    const lead = await this.prisma.lead.create({
      data: {
        source: 'DEMO',
        status: 'NEW',
        propertyAddress: '742 Evergreen Terrace',
        propertyCity: 'Springfield',
        propertyState: 'IL',
        propertyZip: '62704',
        propertyType: 'Single Family',
        bedrooms: 3,
        bathrooms: 2,
        sqft: 1800,
        sellerFirstName: 'Homer',
        sellerLastName: 'Simpson',
        sellerPhone: '+15551234567',
        sellerEmail: 'demo@fasthomes.test',
      },
    });

    const sequence = await this.dripService.startSequence(lead.id);

    return { leadId: lead.id, sequenceId: sequence?.id };
  }

  // ─── AI Prompt Templates ────────────────────────────

  @Get('prompts')
  async listPrompts() {
    return this.prisma.aiPrompt.findMany({
      orderBy: { priority: 'desc' },
    });
  }

  @Get('prompts/:id')
  async getPrompt(@Param('id') id: string) {
    const prompt = await this.prisma.aiPrompt.findUnique({ where: { id } });
    if (!prompt) throw new NotFoundException('Prompt not found');
    return prompt;
  }

  @Audited({
    action: 'ai_prompt.create',
    area: 'settings',
    summary: (c) => `AI prompt "${c.result?.name || c.body?.name || c.body?.scenario || ''}" added`,
    target: (c) => ({ type: 'ai_prompt', id: c.result?.id, label: c.result?.name }),
  })
  @Post('prompts')
  async createPrompt(@Body() body: CreateAiPromptDto) {
    return this.prisma.aiPrompt.create({ data: body });
  }

  @Audited({
    action: 'ai_prompt.update',
    area: 'settings',
    load: (prisma, req) => promptRow(prisma, req.params?.id),
    summary: (c) => `AI prompt "${c.after?.name || c.before?.name || ''}" edited`,
    target: (c) => ({ type: 'ai_prompt', id: c.params.id, label: c.after?.name || c.before?.name }),
  })
  @Patch('prompts/:id')
  async updatePrompt(@Param('id') id: string, @Body() body: UpdateAiPromptDto) {
    const existing = await this.prisma.aiPrompt.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Prompt not found');
    return this.prisma.aiPrompt.update({ where: { id }, data: body });
  }

  @Audited({
    action: 'ai_prompt.delete',
    area: 'settings',
    load: (prisma, req) => promptRow(prisma, req.params?.id),
    summary: (c) => `AI prompt "${c.before?.name || ''}" deleted`,
    target: (c) => ({ type: 'ai_prompt', id: c.params.id, label: c.before?.name }),
  })
  @Delete('prompts/:id')
  async deletePrompt(@Param('id') id: string) {
    const existing = await this.prisma.aiPrompt.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Prompt not found');
    await this.prisma.aiPrompt.delete({ where: { id } });
    return { success: true };
  }

  @Post('prompts/:id/test')
  async testPrompt(@Param('id') id: string) {
    const prompt = await this.prisma.aiPrompt.findUnique({ where: { id } });
    if (!prompt) throw new NotFoundException('Prompt not found');

    // Generate sample drafts using this prompt's systemPrompt with mock data
    const drafts = await this.scoringService.generateMessageDrafts(
      {
        sellerName: 'Jane',
        propertyAddress: '100 Demo Street',
        conversationHistory: ['OUTBOUND: Hi Jane, are you interested in selling?', 'INBOUND: Yes, I might be.'],
        purpose: 'Test prompt generation',
      },
      {
        systemPrompt: prompt.systemPrompt,
        exampleMessages: prompt.exampleMessages as any[] | undefined,
      },
    );

    return { drafts, promptName: prompt.name, scenario: prompt.scenario };
  }
}

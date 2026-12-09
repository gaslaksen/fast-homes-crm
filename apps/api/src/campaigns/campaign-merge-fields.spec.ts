import { BadRequestException } from '@nestjs/common';
import {
  DRIP_MERGE_FIELDS,
  assertMergeFields,
  mergeFieldProblems,
  stepMergeProblems,
} from './campaign-merge-fields.util';
import { CampaignExecutionService } from './campaign-execution.service';
import { CampaignsService } from './campaigns.service';

describe('mergeFieldProblems', () => {
  it('passes wording that uses only known fields, or none', () => {
    expect(mergeFieldProblems('Hi {{firstName}}, this is {{companyName}}.')).toEqual([]);
    expect(mergeFieldProblems('Plain words, no fields.')).toEqual([]);
    expect(mergeFieldProblems(null)).toEqual([]);
  });

  it('names a misspelled field once, however often it appears', () => {
    expect(mergeFieldProblems('Hi {{fristName}}, {{fristName}}')).toEqual(['{{fristName}} is not a merge field']);
  });

  it('refuses spaces inside the braces, which the send would wipe', () => {
    expect(mergeFieldProblems('Hi {{ firstName }}')).toEqual(['{{ firstName }} is not a merge field']);
  });

  it('catches a missing brace and single braces, which would go out as typed', () => {
    expect(mergeFieldProblems('Hi {{firstName}')).toEqual(['a merge field is missing a brace (each needs {{ and }})']);
    expect(mergeFieldProblems('Hi {firstName}')).toEqual(['{firstName} needs double braces']);
  });

  it('carries no field for the surplus amount, a share, or a deadline (owner, 2026-12-09)', () => {
    const keys = DRIP_MERGE_FIELDS.map((f) => f.key.toLowerCase());
    for (const banned of ['quotedshare', 'daysleftline', 'surplusamount', 'county', 'estimatednet']) {
      expect(keys).not.toContain(banned);
    }
    expect(mergeFieldProblems('About {{quotedShare}}')).toEqual(['{{quotedShare}} is not a merge field']);
  });
});

describe('stepMergeProblems', () => {
  it('names the step and which wording', () => {
    expect(
      stepMergeProblems([
        { stepOrder: 1, body: 'Hi {{firstName}}' },
        { stepOrder: 2, subject: 'For {{frstName}}', body: 'ok', relativeBody: 'Hi {{cousin}}' },
      ]),
    ).toEqual([
      'Step 2 subject: {{frstName}} is not a merge field',
      'Step 2 relative version: {{cousin}} is not a merge field',
    ]);
  });
});

describe('assertMergeFields', () => {
  it('refuses with the problems and the list of fields', () => {
    expect(() => assertMergeFields([{ stepOrder: 1, body: '{{nmae}}' }])).toThrow(BadRequestException);
    try {
      assertMergeFields([{ stepOrder: 1, body: '{{nmae}}' }]);
    } catch (e: any) {
      expect(e.message).toMatch(/^Step 1 message: \{\{nmae\}\} is not a merge field\. The merge fields are \{\{firstName\}\}/);
    }
  });
});

describe('renderTemplate fills every listed field', () => {
  it('leaves no braces behind for any field in the list', () => {
    const svc = new CampaignExecutionService(
      {} as any,
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const lead = {
      sellerFirstName: 'Ana',
      sellerLastName: 'Diaz',
      propertyAddress: '1 Main St',
      propertyCity: 'Ocala',
      propertyState: 'FL',
      askingPrice: 100000,
      arv: 150000,
      source: 'SURPLUS',
    };
    for (const f of DRIP_MERGE_FIELDS) {
      const out = svc.renderTemplate(`[{{${f.key}}}]`, lead, null, null, 'Acme');
      expect(out).not.toMatch(/[{}]/);
      expect(out).not.toBe('[]');
    }
  });
});

describe('campaign saves', () => {
  function svc() {
    const create = jest.fn(async ({ data }: any) => ({ id: 'c2', ...data }));
    const prisma: any = {
      campaign: { findFirst: jest.fn().mockResolvedValue({ id: 'c1' }), update: jest.fn() },
      brand: { findFirst: jest.fn() },
      campaignStep: { findMany: jest.fn().mockResolvedValue([]) },
    };
    prisma.$transaction = (fn: any) => fn({ ...prisma, campaign: { ...prisma.campaign, create } });
    return { s: new CampaignsService(prisma), prisma, create };
  }
  const bad = [{ stepOrder: 1, channel: 'TEXT' as const, body: 'Hi {{fristName}}' }];

  it('refuses a new campaign with an unknown field and writes nothing', async () => {
    const { s, create } = svc();
    await expect(s.createCampaign({ name: 'X', steps: bad }, 'org1')).rejects.toThrow(/fristName/);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an edit with an unknown field and writes nothing', async () => {
    const { s, prisma } = svc();
    await expect(s.updateCampaign('c1', { steps: bad }, 'org1')).rejects.toThrow(/fristName/);
    expect(prisma.campaign.update).not.toHaveBeenCalled();
  });

  it('lets an edit without steps through (switching a campaign on, renaming it)', async () => {
    const { s, prisma } = svc();
    jest.spyOn(s, 'getCampaignDetail').mockResolvedValue({} as any);
    await s.updateCampaign('c1', { name: 'Renamed' }, 'org1');
    expect(prisma.campaign.update).toHaveBeenCalled();
  });
});

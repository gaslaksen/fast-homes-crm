import { MailerService } from '../mailer/mailer.service';
import { BrandsService, brandFromRow } from './brands.service';
import { SurplusTemplatesService } from '../surplus/surplus-templates.service';
import { signOffLines, withPersona } from '../common/company.constants';

/**
 * A customer's company, run end to end through what a seller sees: the email
 * signature, the From address, the sign-off, the company name and the AI's
 * name. Nothing of Quick Cash or D.I.G. Deeper may appear in any of it.
 */
const OURS = /quick ?cash|quickcashhomebuyers|dig ?deeper|d\.i\.g|digdeeperllc|888\) ?574|595-9620/i;
const env = (vars: Record<string, string>) => (k: string) => vars[k];
const acme = brandFromRow(
  {
    key: 'acme',
    legalName: 'Acme Recovery LLC',
    shortName: 'Acme',
    phone: '(555) 010-2000',
    phoneE164: '+15550102000',
    website: 'acmerecovery.com',
    websiteUrl: 'https://acmerecovery.com',
    signOff: true,
    emailDomain: 'mail.acmerecovery.com',
    emailFromAddress: 'team@acmerecovery.com',
    filingUrl: 'https://state.example/acme',
    onePagerUrl: 'https://acmerecovery.com/about.pdf',
    aiPersonaName: 'Ava',
  },
  env({}),
);

describe('a customer company never carries yours', () => {
  it('signs and addresses email as the customer', () => {
    const mailer: any = new MailerService({ get: () => undefined } as any, {} as any);
    const wrapped = mailer.wrapEmailBody('Hello there', 'https://unsub', acme, 'Pat Lee');
    expect(wrapped.bodyText + wrapped.bodyHtml).not.toMatch(OURS);
    expect(wrapped.bodyText).toContain('Acme Recovery LLC');

    const identity = mailer.brandConfig(acme);
    expect(identity).toMatchObject({ domain: 'mail.acmerecovery.com', dealsAddress: 'team@acmerecovery.com' });
    const asUser = mailer.userSendIdentity(acme, 'pat@acmerecovery.com');
    expect(asUser.fromAddress).toBe('pat@acmerecovery.com');
    expect(JSON.stringify(asUser)).not.toMatch(OURS);
  });

  it('signs a person\'s text as the customer', () => {
    expect(signOffLines(acme, 'Pat Lee')!.join('\n')).not.toMatch(OURS);
  });

  it('names the customer in messages and calls its AI by its own name', async () => {
    const prisma: any = {
      brand: { findMany: jest.fn(async () => [{ id: 'c1', key: 'acme', legalName: 'Acme Recovery LLC', aiPersonaName: 'Ava', modules: [{ module: 'PROPERTY_LEADS' }, { module: 'SURPLUS_FUNDS' }] }]) },
    };
    const brands = new BrandsService(prisma, { get: () => undefined } as any);
    expect(await brands.businessNameForLead({ source: 'PROPERTY_LEADS', organizationId: 'o9' }, 'Some Org')).toBe('Acme Recovery LLC');
    expect((await brands.forLead({ source: 'SURPLUS', organizationId: 'o9' })).personaName).toBe('Ava');
    expect(withPersona('Hi Tina, this is Dax. In Dax\'s voice.', 'Ava')).toBe("Hi Tina, this is Ava. In Ava's voice.");
    expect(withPersona('this is Dax', 'Dax')).toBe('this is Dax');
  });

  it('puts the customer on surplus letters and the credibility packet', async () => {
    const brands: any = { forLead: jest.fn(async () => acme) };
    const templates = new SurplusTemplatesService({} as any, { get: () => undefined } as any, brands);
    const sender = await templates.senderOf('o9');
    expect(sender).toEqual({ companyName: 'Acme Recovery LLC', phone: '(555) 010-2000', website: 'acmerecovery.com' });
    const ready = await templates.credibilityReadiness('o9');
    expect(ready).toMatchObject({ ready: true, missing: [] });
    expect(await templates.credibilityLinks('o9')).toEqual({
      websiteUrl: 'https://acmerecovery.com',
      sunbizLink: 'https://state.example/acme',
      onePagerLink: 'https://acmerecovery.com/about.pdf',
    });
  });
});

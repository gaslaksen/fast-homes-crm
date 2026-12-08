import { BrandsService, brandFromRow } from './brands.service';

/**
 * Each company's details come from its brands row, and an empty column falls
 * back to what that company used before, so production is unchanged the day
 * this ships and a customer's company carries none of yours.
 */
const env = (vars: Record<string, string>) => (k: string) => vars[k];

describe('brandFromRow', () => {
  it('fills Dig Deeper\'s empty columns from its old variables and constants', () => {
    const b = brandFromRow(
      { key: 'digdeeper', legalName: 'D.I.G. Deeper LLC' },
      env({ MAILGUN_DIGDEEPER_DOMAIN: 'crm.digdeeperllc.com', DIGDEEPER_SUNBIZ_URL: 'https://sunbiz/x' }),
    );
    expect(b).toMatchObject({
      companyName: 'D.I.G. Deeper LLC',
      phone: '(904) 595-9620',
      shortName: 'D.I.G. Deeper',
      signOff: true,
      filingUrl: 'https://sunbiz/x',
      personaName: 'Dax',
      email: { domain: 'crm.digdeeperllc.com', fromAddress: 'deals@digdeeperllc.com', fromName: 'D.I.G. Deeper LLC' },
    });
  });

  it('keeps Quick Cash on its old domain and address when nothing is set', () => {
    const b = brandFromRow({ key: 'qchb', legalName: 'Quick Cash Home Buyers' }, env({}));
    expect(b.email).toEqual({
      domain: 'crm.quickcashhomebuyers.com',
      fromAddress: 'deals@quickcashhomebuyers.com',
      fromName: 'Quick Cash Home Buyers',
    });
    expect(b.phone).toBe('(888) 574-8121');
  });

  it('prefers the row over every fallback', () => {
    const b = brandFromRow(
      { key: 'digdeeper', legalName: 'D.I.G. Deeper LLC', phone: '(904) 555-0000', emailDomain: 'mail.example.com', aiPersonaName: 'Ava', signOff: false },
      env({ MAILGUN_DIGDEEPER_DOMAIN: 'crm.digdeeperllc.com' }),
    );
    expect(b).toMatchObject({ phone: '(904) 555-0000', personaName: 'Ava', signOff: false, email: { domain: 'mail.example.com' } });
  });

  it('gives a customer\'s company nothing of yours', () => {
    const b = brandFromRow(
      { key: 'acme', legalName: 'Acme Home Offers LLC', phone: '(555) 010-2000', website: 'acmeoffers.com' },
      env({ MAILGUN_DOMAIN: 'mail.acmeoffers.com', EMAIL_DEALS_FROM: 'offers@acmeoffers.com' }),
    );
    const text = JSON.stringify(b);
    expect(text).not.toMatch(/quick ?cash|dig ?deeper|d\.i\.g|888|904/i);
    expect(b.email).toEqual({ domain: 'mail.acmeoffers.com', fromAddress: 'offers@acmeoffers.com', fromName: 'Acme Home Offers LLC' });
    expect(b.signOff).toBe(false);
  });
});

describe('BrandsService', () => {
  const rows = [
    { id: 'b1', key: 'qchb', legalName: 'Quick Cash Home Buyers', modules: [{ module: 'PROPERTY_LEADS' }] },
    { id: 'b2', key: 'digdeeper', legalName: 'D.I.G. Deeper LLC', modules: [{ module: 'SURPLUS_FUNDS' }] },
  ];
  const make = (r: any[] = rows) => {
    const prisma: any = { brand: { findMany: jest.fn(async () => r) } };
    return { svc: new BrandsService(prisma, { get: () => undefined } as any), prisma };
  };

  it('picks the company that runs the lead\'s pipeline', async () => {
    const { svc } = make();
    expect((await svc.forLead({ source: 'SURPLUS', organizationId: 'o1' })).key).toBe('digdeeper');
    expect((await svc.forLead({ source: 'PROPERTY_LEADS', organizationId: 'o1' })).key).toBe('qchb');
  });

  it('sends a customer\'s surplus lead as the customer\'s company', async () => {
    const { svc } = make([{ id: 'c1', key: 'acme', legalName: 'Acme Recovery LLC', modules: [{ module: 'SURPLUS_FUNDS' }, { module: 'PROPERTY_LEADS' }] }]);
    expect((await svc.forLead({ source: 'SURPLUS', organizationId: 'o9' })).companyName).toBe('Acme Recovery LLC');
    expect((await svc.forLead({ source: 'FORECLOSURE', organizationId: 'o9' })).companyName).toBe('Acme Recovery LLC');
  });

  it('falls back to the built-in companies with no account or no rows', async () => {
    expect((await make([]).svc.forLead({ source: 'SURPLUS', organizationId: 'o1' })).key).toBe('digdeeper');
    expect((await make().svc.forLead({ source: 'SURPLUS' })).key).toBe('digdeeper');
  });

  it('reads the rows once a minute, not on every send', async () => {
    const { svc, prisma } = make();
    await svc.forLead({ source: 'SURPLUS', organizationId: 'o1' });
    await svc.forLead({ source: 'OTHER', organizationId: 'o1' });
    expect(prisma.brand.findMany).toHaveBeenCalledTimes(1);
    svc.invalidate('o1');
    await svc.forLead({ source: 'SURPLUS', organizationId: 'o1' });
    expect(prisma.brand.findMany).toHaveBeenCalledTimes(2);
  });
});

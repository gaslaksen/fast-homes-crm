import { CompaniesService } from './companies.service';

describe('CompaniesService.forUser', () => {
  function setup(rows: any[]) {
    const prisma: any = { brand: { findMany: jest.fn().mockResolvedValue(rows) } };
    return { prisma, service: new CompaniesService(prisma, { get: () => undefined } as any, { invalidate: jest.fn() } as any) };
  }

  const qchb = {
    id: 'brand_qchb_org1',
    key: 'qchb',
    legalName: 'Quick Cash Home Buyers',
    shortName: null,
    modules: [{ module: 'TAX_SALES' }, { module: 'PROPERTY_LEADS' }, { module: 'PROBATE' }, { module: 'FORECLOSURES' }],
  };
  const dig = {
    id: 'brand_digdeeper_org1',
    key: 'digdeeper',
    legalName: 'D.I.G. Deeper LLC',
    shortName: 'D.I.G. Deeper',
    modules: [{ module: 'SURPLUS_FUNDS' }],
  };

  it('asks only for active companies in the account that this user can see', async () => {
    const { prisma, service } = setup([]);
    await service.forUser('u1', 'org1');
    expect(prisma.brand.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org1', active: true, users: { some: { userId: 'u1' } } },
      }),
    );
  });

  it('puts the company with Property Leads first and orders each menu', async () => {
    const { service } = setup([dig, qchb]);
    const out = await service.forUser('u1', 'org1');

    expect(out.map((c) => c.key)).toEqual(['qchb', 'digdeeper']);
    expect(out[0].modules).toEqual(['PROPERTY_LEADS', 'FORECLOSURES', 'PROBATE', 'TAX_SALES']);
    expect(out[1].modules).toEqual(['SURPLUS_FUNDS']);
  });

  it('shows the spoken name and keeps the filed one', async () => {
    const { service } = setup([dig, qchb]);
    const out = await service.forUser('u1', 'org1');

    expect(out[0].name).toBe('Quick Cash Home Buyers');
    expect(out[1]).toMatchObject({ name: 'D.I.G. Deeper', legalName: 'D.I.G. Deeper LLC' });
  });
});

describe('editing a company', () => {
  const { cleanCompanyField } = require('./companies.service');
  const row = { id: 'b1', organizationId: 'o1', key: 'acme', legalName: 'Acme LLC' };
  const make = () => {
    const prisma: any = {
      brand: {
        findFirst: jest.fn(async () => row),
        update: jest.fn(async ({ data }: any) => ({ ...row, ...data })),
        findMany: jest.fn(async () => [{ ...row, modules: [] }]),
      },
    };
    const brands = { invalidate: jest.fn() };
    return { prisma, brands, svc: new CompaniesService(prisma, { get: () => undefined } as any, brands as any) };
  };

  it('lets only an admin save', async () => {
    await expect(make().svc.update('o1', 'AGENT', 'b1', { legalName: 'X' })).rejects.toThrow(/Only an admin/);
  });

  it('stores the phone in both forms and clears the cache', async () => {
    const { svc, prisma, brands } = make();
    await svc.update('o1', 'ADMIN', 'b1', { phone: '555 010 2000', emailDomain: 'Mail.Acme.com' });
    expect(prisma.brand.update.mock.calls[0][0].data).toMatchObject({
      phone: '(555) 010-2000',
      phoneE164: '+15550102000',
      emailDomain: 'mail.acme.com',
    });
    expect(brands.invalidate).toHaveBeenCalledWith('o1');
  });

  it('refuses another account\'s company', async () => {
    const { svc, prisma } = make();
    prisma.brand.findFirst.mockResolvedValueOnce(null);
    await expect(svc.update('o2', 'ADMIN', 'b1', { legalName: 'X' })).rejects.toThrow(/not found/);
  });

  it('checks each field, and treats empty as not set', () => {
    expect(cleanCompanyField('emailFromAddress', '')).toBeNull();
    expect(() => cleanCompanyField('legalName', ' ')).toThrow(/cannot be empty/);
    expect(() => cleanCompanyField('websiteUrl', 'acme.com')).toThrow(/https/);
    expect(() => cleanCompanyField('emailDomain', 'https://mail.acme.com')).toThrow(/mail.example.com/);
    expect(() => cleanCompanyField('emailFromAddress', 'nope')).toThrow(/not an email/);
    expect(() => cleanCompanyField('aiPersonaName', 'Ava2')).toThrow(/first name/);
    expect(cleanCompanyField('aiPersonaName', 'Ava')).toBe('Ava');
    expect(cleanCompanyField('signOff', 1)).toBe(true);
  });
});

describe('Nest wiring', () => {
  it('can inject BrandsService into CompaniesService (no import cycle)', () => {
    // brands.service and companies.service importing each other left this
    // undefined, and the API crash-looped on boot while every test passed.
    require('reflect-metadata');
    const { BrandsService } = require('./brands.service');
    const types = Reflect.getMetadata('design:paramtypes', CompaniesService) || [];
    expect(types[2]).toBe(BrandsService);
  });
});

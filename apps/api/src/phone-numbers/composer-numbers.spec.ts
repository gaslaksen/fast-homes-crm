import { LeadPhonesService } from './lead-phones.service';
import { PhoneNumbersService, numberBrandKey } from './phone-numbers.service';

/**
 * The composer's To and From defaults.
 *
 * To: the person whose conversation is showing, never a blocked number, and
 * blank (somebody picks) when that person has nothing textable (Geoff,
 * 2026-12-02). From: the company a number is assigned to in Settings.
 */

const CLAIMANT = '9045550100';
const CLAIMANT_2 = '9045550101';
const SON = '3125550141';
const NEIGHBOR = '3525550177';

function surplusLead(over: any = {}, detail: any = {}) {
  return {
    sellerPhone: `+1${CLAIMANT}`,
    doNotContact: false,
    foreclosureDetail: null,
    probateDetail: null,
    taxSaleDetail: null,
    badContacts: null,
    surplusDetail: {
      deceased: false,
      phone1Type: 'Mobile', phone1Dnc: null,
      phone2: CLAIMANT_2, phone2Type: 'Mobile', phone2Dnc: null,
      phone3: null, phone3Type: null, phone3Dnc: null,
      phone4: null, phone4Type: null, phone4Dnc: null,
      heirs: [
        person('heir-son', 'Robert Kessler', 'heir', SON),
        person('heir-nbr', 'Pat Lane', 'neighbor', NEIGHBOR),
      ],
      ...detail,
    },
    ...over,
  };
}

function person(id: string, name: string, role: string, phone: string, over: any = {}) {
  return {
    id, name, role, deceased: false, doNotCall: false,
    phone1: phone, phone1Type: 'Mobile', phone1Dnc: null,
    phone2: null, phone2Type: null, phone2Dnc: null,
    phone3: null, phone3Type: null, phone3Dnc: null,
    phone4: null, phone4Type: null, phone4Dnc: null,
    ...over,
  };
}

/** `inbound` is newest first, like the query. */
function phones(lead: any, inbound: string[] = []) {
  const prisma: any = {
    lead: { findUnique: jest.fn(async () => lead) },
    message: { findMany: jest.fn(async () => inbound.map((n) => ({ from: `+1${n}` }))) },
  };
  return new LeadPhonesService(prisma);
}

describe('the default To', () => {
  it('stays on the claimant when the son texted last (the old default jumped to him)', async () => {
    const svc = phones(surplusLead(), [SON, CLAIMANT_2]);
    expect(await svc.defaultToFor('lead-1')).toBe(`+1${CLAIMANT_2}`);
    expect(await svc.defaultToFor('lead-1', 'claimant')).toBe(`+1${CLAIMANT_2}`);
  });

  it("is the claimant's primary when the claimant never replied", async () => {
    expect(await phones(surplusLead(), [SON]).defaultToFor('lead-1')).toBe(`+1${CLAIMANT}`);
  });

  it("is the son's number when his conversation is showing", async () => {
    expect(await phones(surplusLead(), [CLAIMANT]).defaultToFor('lead-1', 'heir-son')).toBe(`+1${SON}`);
  });

  it('passes over a flagged or bad number for the next clean one', async () => {
    const flagged = surplusLead({}, { phone1Dnc: 'FEDERAL_DNC' });
    expect(await phones(flagged).defaultToFor('lead-1')).toBe(`+1${CLAIMANT_2}`);
    const bad = surplusLead({ badContacts: { phones: [`+1${CLAIMANT}`], emails: [] } });
    expect(await phones(bad).defaultToFor('lead-1')).toBe(`+1${CLAIMANT_2}`);
  });

  it('is blank, not a relative, when the claimant opted out or is deceased', async () => {
    expect(await phones(surplusLead({ doNotContact: true }), [SON]).defaultToFor('lead-1')).toBe('');
    expect(await phones(surplusLead({}, { deceased: true }), [SON]).defaultToFor('lead-1')).toBe('');
  });

  it('is blank when the person showing has nothing textable', async () => {
    const lead = surplusLead();
    lead.surplusDetail.heirs[0].phone1Dnc = 'LITIGATOR';
    expect(await phones(lead).defaultToFor('lead-1', 'heir-son')).toBe('');
  });
});

describe('the To picker list', () => {
  it('keeps blocked numbers with the reason, and names people by their role', async () => {
    const lead = surplusLead({ doNotContact: true }, { phone2Dnc: 'FEDERAL_DNC' });
    const list = await phones(lead).listForLead('lead-1');
    const by = (n: string) => list.find((o) => o.number === `+1${n}`)!;
    expect(by(CLAIMANT).blocked).toBe('Opted out');
    expect(by(CLAIMANT_2).blocked).toBe('Flagged FEDERAL_DNC');
    // The claimant's opt-out is theirs alone.
    expect(by(SON).blocked).toBeNull();
    expect(by(SON).label).toBe('Heir: Robert Kessler');
    expect(by(NEIGHBOR).label).toBe('Neighbor: Pat Lane');
    expect(by(NEIGHBOR).personName).toBe('Pat Lane');
  });
});

describe('the automatic reply target', () => {
  it('still answers whoever just texted, unless that number is blocked', async () => {
    expect(await phones(surplusLead(), [SON]).selectedToFor('lead-1')).toBe(`+1${SON}`);
    const flaggedSon = surplusLead();
    flaggedSon.surplusDetail.heirs[0].phone1Dnc = 'TCPA';
    expect(await phones(flaggedSon, [SON]).selectedToFor('lead-1')).toBe(`+1${CLAIMANT}`);
  });
});

describe('which company a sending number belongs to', () => {
  const DD_PUBLISHED = '+19045959620';
  const DD_EXTRA = '+19045550999';
  const QC = '+17045299523';

  it('goes by the company assigned in Settings, else the published-number rule', () => {
    expect(numberBrandKey({ number: DD_EXTRA, brandKey: 'digdeeper' })).toBe('digdeeper');
    expect(numberBrandKey({ number: DD_PUBLISHED, brandKey: null })).toBe('digdeeper');
    expect(numberBrandKey({ number: DD_EXTRA, brandKey: null })).toBe('qchb');
    expect(numberBrandKey({ number: DD_PUBLISHED, brandKey: 'qchb' })).toBe('qchb');
  });

  function numbersFor(source: string) {
    const rows = [
      { id: 'a', number: QC, label: 'Charlotte', smsEnabled: true, voiceEnabled: true, isDefault: true, active: true, sortOrder: 0, brandId: null, brand: null },
      { id: 'b', number: DD_EXTRA, label: 'Tampa', smsEnabled: true, voiceEnabled: true, isDefault: false, active: true, sortOrder: 1, brandId: 'brand-dd', brand: { key: 'digdeeper' } },
    ];
    const prisma: any = {
      phoneNumber: { findMany: jest.fn(async () => rows) },
      lead: { findUnique: jest.fn(async () => ({ source })) },
    };
    return new PhoneNumbersService(prisma, { get: () => undefined } as any);
  }

  it('offers an extra Dig Deeper line on a surplus case and not on a seller lead', async () => {
    expect((await numbersFor('SURPLUS').smsNumbersForLead('lead-1')).numbers.map((n) => n.number)).toEqual([DD_EXTRA]);
    expect((await numbersFor('PROPERTY_LEADS').smsNumbersForLead('lead-1')).numbers.map((n) => n.number)).toEqual([QC]);
  });

  it('matches a text to an extra Dig Deeper line against surplus cases first', async () => {
    const prisma: any = {
      phoneNumber: { findFirst: jest.fn(async () => ({ brand: { key: 'digdeeper' } })) },
      lead: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
      surplusHeir: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
      $queryRaw: jest.fn(async () => []),
    };
    await new LeadPhonesService(prisma).findLeadByPhone(`+1${CLAIMANT}`, DD_EXTRA);
    expect(prisma.lead.findFirst.mock.calls[0][0].where.source).toBe('SURPLUS');
  });
});

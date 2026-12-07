import { SurplusService } from './surplus.service';

/** Editing the case clock by hand: every claimant on the case, a note, and the lock. */
function build(detail: any) {
  const lead = {
    id: 'lead-1',
    source: 'SURPLUS',
    organizationId: 'org-1',
    sellerFirstName: 'Ann',
    sellerLastName: 'Lee',
    surplusDetail: detail,
  };
  const prisma: any = {
    lead: { findFirst: jest.fn(async () => lead), update: jest.fn(async () => ({})) },
    surplusDetail: { updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn(async () => ({})) },
    note: { create: jest.fn(async () => ({})) },
    activity: { create: jest.fn(async () => ({})) },
  };
  const service = new SurplusService(prisma, {} as any, {} as any, {} as any);
  // The panel reload after the save is not under test.
  (service as any).getOne = jest.fn(async () => ({}));
  (service as any).get = jest.fn(async () => ({}));
  return { service, prisma };
}

const base = {
  id: 'd-1',
  organizationId: 'org-1',
  county: 'Duval',
  caseNumber: '2026-0101TD',
  stage: 'New',
  saleDate: new Date('2026-05-01T00:00:00Z'),
  noticeDate: new Date('2026-05-01T00:00:00Z'),
  noticeConfirmed: false,
  noticeDateSource: null,
};

describe('SurplusService clock edit', () => {
  it('confirms a typed notice date, gives it to the whole case and leaves a note', async () => {
    const { service, prisma } = build({ ...base });
    await service.update('lead-1', { noticeDate: '2026-08-18' }, 'org-1', 'user-1');

    const written = prisma.lead.update.mock.calls[0][0].data.surplusDetail.update;
    expect(written.noticeConfirmed).toBe(true);
    expect(written.noticeDateSource).toBe('manual');
    expect(written.noticeDate.toISOString().slice(0, 10)).toBe('2026-08-18');

    const siblings = prisma.surplusDetail.updateMany.mock.calls[0][0];
    expect(siblings.where).toMatchObject({ id: { not: 'd-1' }, organizationId: 'org-1', county: 'Duval', caseNumber: '2026-0101TD' });
    expect(siblings.data).toMatchObject({ noticeConfirmed: true, noticeDateSource: 'manual' });

    expect(prisma.note.create.mock.calls[0][0].data.content).toMatch(/^Notice date changed from May 1, 2026 to Aug 18, 2026/);
  });

  it('moves the estimate with a new sale date', async () => {
    const { service, prisma } = build({ ...base });
    await service.update('lead-1', { saleDate: '2026-05-12' }, 'org-1', 'user-1');
    const written = prisma.lead.update.mock.calls[0][0].data.surplusDetail.update;
    expect(written.noticeDate.toISOString().slice(0, 10)).toBe('2026-05-12');
    expect(written.noticeConfirmed).toBeUndefined();
  });

  it('refuses a date it cannot read', async () => {
    const { service } = build({ ...base });
    await expect(service.update('lead-1', { saleDate: 'next week' }, 'org-1', 'user-1')).rejects.toThrow('saleDate is not a date.');
  });

  it('touches no other claimant when no date changed', async () => {
    const { service, prisma } = build({ ...base });
    await service.update('lead-1', { callNotes: 'Daughter answers the landline.' }, 'org-1', 'user-1');
    expect(prisma.surplusDetail.updateMany).not.toHaveBeenCalled();
    expect(prisma.note.create).not.toHaveBeenCalled();
  });
});

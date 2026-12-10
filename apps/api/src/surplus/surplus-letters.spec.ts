import { SurplusService } from './surplus.service';

/**
 * The Letter sent checkbox and the Letters view on the board.
 */
function build(detail: any) {
  const prisma: any = {
    lead: {
      findFirst: jest.fn(async () => ({ id: 'lead1', sellerFirstName: 'Jane', sellerLastName: 'Holmok', surplusDetail: detail })),
      update: jest.fn(async () => ({})),
      findMany: jest.fn(),
    },
    surplusDetail: {
      findUnique: jest.fn(async () => ({ letterMailedAt: new Date('2026-12-02T12:00:00Z'), letterMailedTo: '1 Main St, Ocala, FL 34470' })),
      update: jest.fn(async () => ({})),
    },
    activity: { create: jest.fn(async () => ({})) },
    note: { create: jest.fn(async () => ({})) },
  };
  const svc = new SurplusService(prisma, {} as any, {} as any, {} as any);
  const markLetterMailed = jest
    .spyOn(svc, 'markLetterMailed')
    .mockResolvedValue({ updated: 1, mailedAt: new Date('2026-12-02T12:00:00Z') } as any);
  return { svc, prisma, markLetterMailed };
}

describe('SurplusService.setLetterSent', () => {
  it('records today as a letter and logs a Lettered touch on the timeline', async () => {
    const { svc, prisma, markLetterMailed } = build({ id: 'd1', letterMailedAt: null, letterMailedTo: null });
    const out = await svc.setLetterSent('lead1', true, 'org1', 'user1');
    expect(markLetterMailed).toHaveBeenCalledWith(['lead1'], { mailedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }, 'user1', 'org1');
    expect(prisma.activity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'LETTERED',
        description: 'Lettered: letter sent Wed 12/2/2026 to Jane Holmok at 1 Main St, Ocala, FL 34470',
      }),
    });
    expect(prisma.lead.update).toHaveBeenCalledWith({
      where: { id: 'lead1' },
      data: { touchCount: { increment: 1 }, lastTouchedAt: expect.any(Date) },
    });
    expect(out.sent).toBe(true);
  });

  it('does not record a second letter when the box is already ticked', async () => {
    const { svc, prisma, markLetterMailed } = build({ id: 'd1', letterMailedAt: new Date('2026-11-20T12:00:00Z') });
    const out = await svc.setLetterSent('lead1', true, 'org1', 'user1');
    expect(markLetterMailed).not.toHaveBeenCalled();
    expect(prisma.activity.create).not.toHaveBeenCalled();
    expect(out.sent).toBe(true);
  });

  it('unticking clears the date, keeps the letter history, and says so', async () => {
    const { svc, prisma } = build({ id: 'd1', letterMailedAt: new Date('2026-12-02T12:00:00Z'), letterMailedTo: '1 Main St' });
    const out = await svc.setLetterSent('lead1', false, 'org1', 'user1');
    expect(prisma.surplusDetail.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { letterMailedAt: null, letterMailedTo: null },
    });
    expect(prisma.activity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'LETTER_UNCHECKED', description: expect.stringContaining('was Wed 12/2/2026') }),
    });
    // Nothing is deleted: no surplusLetter delegate is even reachable here.
    expect(prisma.surplusLetter).toBeUndefined();
    expect(out.sent).toBe(false);
  });
});

describe('SurplusService.list letters view', () => {
  const row = (id: string, daysSinceSale: number, extra: any = {}) => ({
    id,
    daysSinceSale,
    queue: 'trace',
    workScore: 10,
    stage: 'New',
    phones: [],
    cleanPhoneCount: 0,
    letterMailedAt: null,
    ...extra,
  });

  function listWith(rows: any[]) {
    const prisma: any = { lead: { findMany: jest.fn(async () => rows.map((r) => ({ id: r.id, surplusDetail: {}, row: r }))) } };
    const svc = new SurplusService(prisma, {} as any, {} as any, {} as any);
    jest.spyOn(svc as any, 'rowContext').mockResolvedValue({});
    jest.spyOn(svc as any, 'toRow').mockImplementation((l: any) => l.row);
    jest.spyOn(svc as any, 'countiesInUse').mockResolvedValue([]);
    return { svc, prisma };
  }

  it('asks for A and B Tier sold 50 to 330 days ago, ignoring the queue and early toggle', async () => {
    const { svc, prisma } = listWith([row('a', 60)]);
    const out = await svc.list({ letters: true, queue: 'call', hideEarly: true, group: 'lead' } as any);
    const where = prisma.lead.findMany.mock.calls[0][0].where.surplusDetail.is;
    expect(where.AND).toEqual([{ OR: [{ reviewRating: { in: ['A', 'B'] } }] }]);
    expect(where.saleDate.gte).toBeInstanceOf(Date);
    expect(where.saleDate.lte).toBeInstanceOf(Date);
    // The trace-queue row is kept although the board asked for Call now.
    expect(out.data.map((r: any) => r.id)).toEqual(['a']);
  });

  it('keeps day 50 to 330 exactly, oldest sale first, all on one page', async () => {
    const rows = [row('d49', 49), row('d50', 50), row('d105', 105), row('d200', 200), row('d330', 330), row('d331', 331), row('d80', 80)];
    const { svc } = listWith(rows);
    const out = await svc.list({ letters: true, group: 'lead', pageSize: 1000 } as any);
    expect(out.data.map((r: any) => r.id)).toEqual(['d330', 'd200', 'd105', 'd80', 'd50']);
    expect(out.pageSize).toBe(1000);
  });

  it('narrows to letters not sent and to day 100 or later', async () => {
    const rows = [row('sent', 104, { letterMailedAt: new Date() }), row('late', 101), row('early', 70)];
    const notSent = await listWith(rows).svc.list({ letters: true, lettersNotSent: true, group: 'lead' } as any);
    expect(notSent.data.map((r: any) => r.id)).toEqual(['late', 'early']);
    const past = await listWith(rows).svc.list({ letters: true, lettersPastCallDay: true, group: 'lead' } as any);
    expect(past.data.map((r: any) => r.id)).toEqual(['sent', 'late']);
  });
});

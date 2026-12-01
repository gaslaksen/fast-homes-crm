import { planStepMerge, StoredStep } from './campaign-step-merge.util';

const saved = (id: string, stepOrder: number, delayDays = stepOrder - 1): StoredStep => ({
  id,
  stepOrder,
  delayDays,
  delayHours: 0,
  sendWindowStart: '09:00',
  sendWindowEnd: '18:00',
});

// What the builder posts back for a saved step: its id plus its fields.
const sent = (s: StoredStep, over: Partial<StoredStep> = {}) => ({ ...s, ...over });

const THREE = [saved('a', 1), saved('b', 2), saved('c', 3)];

describe('planStepMerge', () => {
  it('treats a wording-only edit as no schedule change', () => {
    const plan = planStepMerge(THREE, THREE.map((s) => ({ ...sent(s), body: 'new words' })));
    expect(plan.scheduleChanged).toBe(false);
    expect(plan.positionsChanged).toBe(false);
    expect(plan.updates.map((u) => u.id)).toEqual(['a', 'b', 'c']);
    expect(plan.creates).toHaveLength(0);
    expect(plan.removedIds).toEqual([]);
  });

  it('treats an empty send window and a null one as the same', () => {
    const stored = [{ ...saved('a', 1), sendWindowStart: null, sendWindowEnd: null }];
    const plan = planStepMerge(stored, [{ ...stored[0], sendWindowStart: '', sendWindowEnd: '' }]);
    expect(plan.scheduleChanged).toBe(false);
  });

  it('flags a changed delay or send window as a schedule change', () => {
    expect(planStepMerge(THREE, [sent(THREE[0]), sent(THREE[1], { delayDays: 5 }), sent(THREE[2])]).scheduleChanged).toBe(true);
    expect(planStepMerge(THREE, [sent(THREE[0], { sendWindowStart: '10:00' }), sent(THREE[1]), sent(THREE[2])]).scheduleChanged).toBe(true);
  });

  it('matches steps by id, so an insert does not rewrite the steps after it', () => {
    // Builder inserts a new step after step 1 and renumbers: b becomes 3, c becomes 4.
    const incoming = [sent(THREE[0]), { stepOrder: 2, delayDays: 0 }, sent(THREE[1], { stepOrder: 3 }), sent(THREE[2], { stepOrder: 4 })];
    const plan = planStepMerge(THREE, incoming);

    expect(plan.updates.map((u) => [u.id, u.step.stepOrder])).toEqual([['a', 1], ['b', 3], ['c', 4]]);
    expect(plan.creates).toHaveLength(1);
    expect(plan.scheduleChanged).toBe(true);
    // Received a and b: now positioned on b's new slot, so the inserted step is
    // never sent to them and c comes next.
    expect(plan.remapPosition(2)).toBe(3);
    // Received only a: the inserted step comes next.
    expect(plan.remapPosition(1)).toBe(1);
    expect(plan.remapPosition(0)).toBe(0);
  });

  it('keeps a lead on the right step when an earlier step is deleted', () => {
    // Delete a; b and c renumber to 1 and 2.
    const plan = planStepMerge(THREE, [sent(THREE[1], { stepOrder: 1 }), sent(THREE[2], { stepOrder: 2 })]);
    expect(plan.removedIds).toEqual(['a']);
    // Received a and b: b is now step 1, so c (step 2) comes next.
    expect(plan.remapPosition(2)).toBe(1);
    // Received only a, which is gone: start at b, which they never got.
    expect(plan.remapPosition(1)).toBe(0);
  });

  it('falls back to the nearest earlier surviving step when the last one received is deleted', () => {
    // Delete b.
    const plan = planStepMerge(THREE, [sent(THREE[0]), sent(THREE[2], { stepOrder: 2 })]);
    // Received a and b: b is gone, a survives at 1, so c comes next and nothing repeats.
    expect(plan.remapPosition(2)).toBe(1);
  });

  it('keeps the count of messages received when the whole sequence is replaced', () => {
    // The AI writer returns new steps with no ids.
    const plan = planStepMerge(THREE, [{ stepOrder: 1 }, { stepOrder: 2 }, { stepOrder: 3 }, { stepOrder: 4 }]);
    expect(plan.removedIds).toEqual(['a', 'b', 'c']);
    expect(plan.creates).toHaveLength(4);
    expect(plan.remapPosition(2)).toBe(2);
    expect(plan.remapPosition(3)).toBe(3);
  });

  it('caps the kept count at the new sequence length', () => {
    const plan = planStepMerge(THREE, [{ stepOrder: 1 }]);
    expect(plan.remapPosition(3)).toBe(1);
  });

  it('does not trust an id from another campaign or a duplicated id', () => {
    const plan = planStepMerge(THREE, [
      sent(THREE[0]),
      { ...sent(THREE[0]), stepOrder: 2 },
      { id: 'someone-elses', stepOrder: 3 },
    ]);
    expect(plan.updates.map((u) => u.id)).toEqual(['a']);
    expect(plan.creates).toHaveLength(2);
    expect(plan.removedIds).toEqual(['b', 'c']);
  });
});

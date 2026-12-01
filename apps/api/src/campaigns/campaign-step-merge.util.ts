/**
 * How a campaign edit maps onto the steps already saved, and what it means for
 * the people already enrolled.
 *
 * Steps are matched by id, not by position. The builder renumbers steps when
 * one is inserted or deleted, so matching by position quietly rewrote step 2
 * with step 3's message, and an enrolled lead whose progress said "done
 * through step 2" was then sent a message they had already had, or skipped
 * one they had not. Enrollments track progress by position
 * (`currentStepOrder`), so after an edit each one is moved to the new position
 * of the last step it actually received.
 */

export interface StoredStep {
  id: string;
  stepOrder: number;
  delayDays: number;
  delayHours: number;
  sendWindowStart: string | null;
  sendWindowEnd: string | null;
}

export interface IncomingStep {
  id?: string;
  stepOrder: number;
  delayDays?: number;
  delayHours?: number;
  sendWindowStart?: string | null;
  sendWindowEnd?: string | null;
}

export interface StepMergePlan<T extends IncomingStep> {
  /** Incoming steps that update a saved step in place, with its id. */
  updates: { id: string; step: T }[];
  /** Incoming steps with no saved match, to be created. */
  creates: T[];
  /** Saved steps the edit leaves out. */
  removedIds: string[];
  /**
   * True when a send time could differ after the edit: a step added, removed
   * or moved, or a delay or send window changed. A wording-only edit is false,
   * and the enrolled leads' schedules are then left exactly as they are.
   */
  scheduleChanged: boolean;
  /** True when any saved step changes position or is removed, or one is inserted. */
  positionsChanged: boolean;
  /**
   * The new `currentStepOrder` for an enrollment that had completed steps
   * 1..position before the edit.
   */
  remapPosition: (position: number) => number;
}

const windowOf = (v: string | null | undefined) => (v ? v : null);

export function planStepMerge<T extends IncomingStep>(
  existing: StoredStep[],
  incoming: T[],
): StepMergePlan<T> {
  const savedById = new Map(existing.map((s) => [s.id, s]));
  const updates: { id: string; step: T }[] = [];
  const creates: T[] = [];
  const claimed = new Set<string>();

  for (const step of incoming) {
    const saved = step.id ? savedById.get(step.id) : undefined;
    // An id the campaign does not own, or one already used by an earlier
    // step in the same request, is treated as a new step rather than trusted.
    if (saved && !claimed.has(saved.id)) {
      claimed.add(saved.id);
      updates.push({ id: saved.id, step });
    } else {
      creates.push(step);
    }
  }

  const removedIds = existing.filter((s) => !claimed.has(s.id)).map((s) => s.id);
  const newOrderById = new Map(updates.map((u) => [u.id, u.step.stepOrder]));

  const moved = updates.some((u) => savedById.get(u.id)!.stepOrder !== u.step.stepOrder);
  const retimed = updates.some((u) => {
    const saved = savedById.get(u.id)!;
    return (
      saved.delayDays !== (u.step.delayDays ?? 0) ||
      saved.delayHours !== (u.step.delayHours ?? 0) ||
      windowOf(saved.sendWindowStart) !== windowOf(u.step.sendWindowStart) ||
      windowOf(saved.sendWindowEnd) !== windowOf(u.step.sendWindowEnd)
    );
  });
  const positionsChanged = moved || creates.length > 0 || removedIds.length > 0;

  const savedByOrder = new Map(existing.map((s) => [s.stepOrder, s]));

  function remapPosition(position: number): number {
    if (position <= 0) return 0;
    // Nothing saved survives: the whole sequence was replaced (for example by
    // the AI writer). Keep the lead at the same count of messages received,
    // so a lead four messages in does not start again with an introduction.
    if (newOrderById.size === 0) return Math.min(position, incoming.length);
    // The last step received, or failing that the nearest earlier one that
    // survives. Steps between it and the old position were deleted, so
    // nothing the lead already received is sent again.
    for (let order = position; order >= 1; order--) {
      const saved = savedByOrder.get(order);
      if (saved && newOrderById.has(saved.id)) return newOrderById.get(saved.id)!;
    }
    return 0;
  }

  return {
    updates,
    creates,
    removedIds,
    scheduleChanged: positionsChanged || retimed,
    positionsChanged,
    remapPosition,
  };
}

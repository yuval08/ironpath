import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROGRAMS } from '@/data/programs';
import { makeResult } from '@/test/factories';
import type { ExercisePrescription, ExerciseResult } from '@/types';
import { SupersetGroup } from './SupersetGroup';
import type { SupersetMember } from './SupersetGroup';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const weeks = PROGRAMS['core-specialization-9wk'].buildWeeks({ weightUnit: 'lb' });
const block = (week: number, dayType: string, key: string) =>
  weeks[week - 1]!.days.find((d) => d.dayType === dayType)!.prescriptions.filter(
    (p) => p.block === key,
  );

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const open = (p: ExercisePrescription): ExerciseResult =>
  makeResult(
    p.exerciseId,
    Array.from({ length: p.sets }, () => ({ completed: false, weight: 60, reps: 10 })),
    { prescriptionId: p.id, completed: false },
  );

/**
 * Renders a superset with every card expanded and feeds each emitted result back
 * in, the way the live session does. `tick(slot, set)` ticks working set `set`
 * (1-based) of slot index `slot`.
 */
async function render(prescriptions: ExercisePrescription[], autoAdvance = false) {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onRest = vi.fn();
  const onFocus = vi.fn();
  const results = new Map(prescriptions.map((p) => [p.id, open(p)]));
  const draw = async () => {
    const members: SupersetMember[] = prescriptions.map((p) => ({
      prescription: p,
      result: results.get(p.id)!,
      previous: null,
      history: [],
      lastSnapshot: null,
      verdict: null,
    }));
    await act(async () =>
      root.render(
        <>
          {members.map((m) => (
            // Each card expanded: SupersetGroup shows one at a time, so render the
            // group once per member with that member expanded.
            <div key={m.prescription.id} data-slot={m.prescription.id}>
              <SupersetGroup
                members={members}
                weightUnit="lb"
                expandedId={m.prescription.id}
                currentId={null}
                onToggleExpand={() => {}}
                onFocus={onFocus}
                autoAdvance={autoAdvance}
                onChange={async (next) => {
                  results.set(next.prescriptionId, next);
                }}
                onRest={onRest}
              />
            </div>
          ))}
        </>,
      ),
    );
  };
  await draw();
  cleanup = async () => {
    await act(async () => root.unmount());
  };
  const scope = (slot: number) =>
    host.querySelector(`[data-slot="${prescriptions[slot]!.id}"] .exercise-body`)!;
  const tick = async (slot: number, set: number) => {
    const button = scope(slot).querySelectorAll<HTMLButtonElement>('.set-row .check-btn')[set - 1];
    await act(async () => button!.click());
    await draw();
  };
  const clickIn = async (slot: number, selector: string) => {
    await act(async () => scope(slot).querySelector<HTMLButtonElement>(selector)!.click());
    await draw();
  };
  return { onRest, onFocus, tick, clickIn, results };
}

describe('superset execution', () => {
  it('no timer between A1 and A2, group rest after each round, last round solo', async () => {
    // Monday weeks 1-2: chest press 3 sets, leg curl 2 sets, 90 s after the round.
    const members = block(1, 'fullA', 'A');
    expect(members.map((m) => m.sets)).toEqual([3, 2]);
    const ui = await render(members);

    await ui.tick(0, 1);
    expect(ui.onRest).not.toHaveBeenCalled();
    await ui.tick(1, 1);
    expect(ui.onRest).toHaveBeenLastCalledWith(90);
    await ui.tick(0, 2);
    expect(ui.onRest).toHaveBeenCalledTimes(1);
    await ui.tick(1, 2);
    expect(ui.onRest).toHaveBeenCalledTimes(2);
    // Round 3 is the chest press alone: it rests on its own.
    await ui.tick(0, 3);
    expect(ui.onRest).toHaveBeenCalledTimes(3);
    expect(ui.onRest).toHaveBeenLastCalledWith(90);
  });

  it('rests at the end of a round even when the slots are done out of order', async () => {
    const members = block(1, 'fullA', 'A');
    const ui = await render(members);
    await ui.tick(1, 1);
    expect(ui.onRest).not.toHaveBeenCalled();
    await ui.tick(0, 1);
    expect(ui.onRest).toHaveBeenCalledWith(90);
  });

  it('handles the longer member second (Friday: step-up 2, leg curl 3 with its drop)', async () => {
    const members = block(3, 'fullC', 'A');
    expect(members.map((m) => [m.exerciseId, m.sets])).toEqual([
      ['step-up', 2],
      ['lying-leg-curl', 3],
    ]);
    const ui = await render(members);
    for (const round of [1, 2]) {
      await ui.tick(0, round);
      await ui.tick(1, round);
    }
    expect(ui.onRest).toHaveBeenCalledTimes(2);
    // Round 3: the leg curl alone; the drop follows with no rest, then the rest.
    await ui.tick(1, 3);
    expect(ui.onRest).toHaveBeenCalledTimes(2);
    expect(ui.results.get(members[1]!.id)!.sets[2]!.drops).toHaveLength(1);
    await ui.clickIn(1, '.drop-block .check-btn');
    expect(ui.onRest).toHaveBeenCalledTimes(3);
    expect(ui.onRest).toHaveBeenLastCalledWith(90);
  });

  it('walks to the other slot only once the drop is done', async () => {
    const members = block(3, 'fullA', 'A');
    const ui = await render(members, true);
    await ui.tick(0, 1);
    expect(ui.onFocus).toHaveBeenLastCalledWith(members[1]!.id);
    await ui.tick(1, 1);
    await ui.tick(0, 2);
    await ui.tick(1, 2);
    ui.onFocus.mockClear();
    await ui.tick(0, 3);
    // The drop row is next: no rest, no walking away.
    expect(ui.onFocus).not.toHaveBeenCalled();
    expect(ui.onRest).toHaveBeenCalledTimes(2);
    await ui.clickIn(0, '.drop-block .check-btn');
    expect(ui.onRest).toHaveBeenCalledTimes(3);
  });
});

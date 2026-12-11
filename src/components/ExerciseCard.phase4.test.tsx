import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROGRAMS } from '@/data/programs';
import { makeResult } from '@/test/factories';
import type { ExercisePrescription, ExerciseResult, SetResult } from '@/types';
import { ExerciseCard } from './ExerciseCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const weeks = PROGRAMS['core-specialization-9wk'].buildWeeks({ weightUnit: 'lb' });
const find = (week: number, dayType: string, exerciseId: string) =>
  weeks[week - 1]!.days.find((d) => d.dayType === dayType)!.prescriptions.find(
    (p) => p.exerciseId === exerciseId,
  )!;

const squat = find(1, 'fullA', 'smith-machine-squat');
const pressW1 = find(1, 'fullA', 'chest-press-machine');
const pressW3 = find(3, 'fullA', 'chest-press-machine');
const carry = find(1, 'fullA', 'suitcase-carry');

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function render(
  prescription: ExercisePrescription,
  initial: ExerciseResult,
  extra: { previous?: ExerciseResult | null; restAfter?: (next: ExerciseResult) => number } = {},
) {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onChange = vi.fn();
  const onRest = vi.fn();
  const onSetToggled = vi.fn();
  const draw = async (next: ExerciseResult) => {
    await act(async () =>
      root.render(
        <ExerciseCard
          prescription={prescription}
          result={next}
          previous={extra.previous ?? null}
          weightUnit="lb"
          isCurrent
          expanded
          onToggleExpand={() => {}}
          onChange={onChange}
          onRest={onRest}
          onSetToggled={onSetToggled}
          restAfter={extra.restAfter}
        />,
      ),
    );
  };
  await draw(initial);
  cleanup = async () => {
    await act(async () => root.unmount());
  };
  /** Clicks, then re-renders with what the card emitted — like the live session would. */
  const click = async (el: Element | null | undefined) => {
    if (!el) throw new Error('element not found');
    await act(async () => (el as HTMLButtonElement).click());
    const next = onChange.mock.lastCall![0] as ExerciseResult;
    await draw(next);
    return next;
  };
  /** Types into an input the way a user would, then re-renders with the emitted result. */
  const type = async (el: HTMLInputElement | null, value: string) => {
    if (!el) throw new Error('input not found');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const next = onChange.mock.lastCall![0] as ExerciseResult;
    await draw(next);
    return next;
  };
  const checks = () => [...host.querySelectorAll<HTMLButtonElement>('.check-btn')];
  const button = (text: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  return { host, onRest, onSetToggled, click, type, checks, button };
}

const sets = (spec: Partial<SetResult>[]) => spec;

describe('prescribed ramp sets', () => {
  const result = () =>
    makeResult(
      'smith-machine-squat',
      sets([
        { isWarmUp: true, completed: false },
        { isWarmUp: true, completed: false },
        { isWarmUp: true, completed: false },
        { completed: false, weight: 135 },
        { completed: false, weight: 135 },
        { completed: false, weight: 135 },
      ]),
      { prescriptionId: squat.id, completed: false },
    );

  it('captions each ramp row "12 reps @ 40% ≈ X" from the working weight, rounded to the step', async () => {
    const ui = await render(squat, result());
    const captions = [...ui.host.querySelectorAll('.set-caption')].map((c) => c.textContent);
    expect(captions).toEqual([
      '12 reps @ 40% ≈ 55 lb',
      '6 reps @ 65% ≈ 90 lb',
      '3 reps @ 80% ≈ 110 lb',
    ]);
    expect(ui.host.textContent).toContain('60 s rest after the last');
  });

  it('falls back to last session’s working weight when today has none', async () => {
    const today = result();
    today.sets.forEach((s) => (s.isWarmUp ? null : (s.weight = null)));
    const previous = makeResult('smith-machine-squat', [{ weight: 100 }, { weight: 100 }]);
    const ui = await render(squat, today, { previous });
    expect(ui.host.querySelector('.set-caption')?.textContent).toBe('12 reps @ 40% ≈ 40 lb');
  });

  it('starts no rest between ramp sets, 60 s after the last, and logs the planned values', async () => {
    const ui = await render(squat, result());
    let next = await ui.click(ui.checks()[0]);
    expect(next.sets[0]).toMatchObject({ completed: true, reps: 12, weight: 55 });
    expect(ui.onRest).not.toHaveBeenCalled();
    next = await ui.click(ui.checks()[1]);
    expect(ui.onRest).not.toHaveBeenCalled();
    next = await ui.click(ui.checks()[2]);
    expect(next.sets[2]).toMatchObject({ completed: true, reps: 3, weight: 110 });
    expect(ui.onRest).toHaveBeenCalledTimes(1);
    expect(ui.onRest).toHaveBeenLastCalledWith(60);
    // Ramp sets never walk a superset on.
    expect(ui.onSetToggled).not.toHaveBeenCalled();
    // Working sets keep their own rest.
    await ui.click(ui.checks()[3]);
    expect(ui.onRest).toHaveBeenLastCalledWith(120);
  });

  it('a ramp row ticked late, after a working set, starts no rest', async () => {
    const late = result();
    late.sets[0]!.completed = true;
    late.sets[1]!.completed = true;
    late.sets[3]!.completed = true;
    const ui = await render(squat, late);
    await ui.click(ui.checks()[2]);
    expect(ui.onRest).not.toHaveBeenCalled();
  });
});

describe('drop sets', () => {
  const result = (prescriptionId: string) =>
    makeResult(
      'chest-press-machine',
      sets([
        { completed: true, weight: 60, reps: 12 },
        { completed: true, weight: 60, reps: 11 },
        { completed: false, weight: 60, reps: null },
      ]),
      { prescriptionId, completed: false },
    );

  it('weeks without a drop show no drop and rest as usual', async () => {
    expect(pressW1.dropSet ?? null).toBeNull();
    const ui = await render(pressW1, result(pressW1.id), { restAfter: () => 90 });
    expect(ui.host.querySelector('.drop-preview, .drop-block')).toBeNull();
    const next = await ui.click(ui.checks()[2]);
    expect(next.sets[2]!.drops).toBeUndefined();
    expect(ui.onRest).toHaveBeenCalledWith(90);
  });

  it('presents the drop row immediately with no rest, then rests when it is ticked', async () => {
    expect(pressW3.dropSet).toMatchObject({ setNumber: 3, reductionPercent: 25 });
    const ui = await render(pressW3, result(pressW3.id), { restAfter: () => 90 });
    expect(ui.host.querySelector('.drop-preview')?.textContent).toMatch(/−25%/);

    const next = await ui.click(ui.checks()[2]);
    // Original set keeps its own weight; the reduced segment is stored separately.
    expect(next.sets[2]).toMatchObject({ completed: true, weight: 60 });
    expect(next.sets[2]!.drops).toEqual([{ weight: 45, reps: null, rir: null, completed: false }]);
    expect(next.completed).toBe(false);
    expect(ui.onRest).not.toHaveBeenCalled();
    expect(ui.onSetToggled).not.toHaveBeenCalled();
    expect(ui.host.querySelector('.drop-block.pending')).not.toBeNull();
    expect(ui.host.querySelector('.drop-block .set-caption')?.textContent).toBe(
      'Drop: 45 lb × 8-12',
    );
    expect(ui.host.textContent).not.toContain('Done');

    // Type the drop reps, then tick it: now the round's rest starts.
    const typed = await ui.type(
      ui.host.querySelector<HTMLInputElement>('.drop-block input[aria-label*="Reps"]'),
      '10',
    );
    expect(typed.sets[2]!.drops![0]).toMatchObject({ weight: 45, reps: 10, completed: false });
    expect(ui.onRest).not.toHaveBeenCalled();
    const withReps = await ui.click(ui.host.querySelector('.drop-block .check-btn'));
    expect(withReps.sets[2]!.drops![0]).toMatchObject({ weight: 45, reps: 10, completed: true });
    expect(withReps.completed).toBe(true);
    expect(ui.onRest).toHaveBeenCalledTimes(1);
    expect(ui.onRest).toHaveBeenCalledWith(90);
    expect(ui.onSetToggled).toHaveBeenCalledWith(true);
  });

  it('skipping the drop starts the rest; undo brings the row back', async () => {
    const ui = await render(pressW3, result(pressW3.id), { restAfter: () => 90 });
    await ui.click(ui.checks()[2]);
    const skipped = await ui.click(ui.button('Skip drop'));
    expect(skipped.sets[2]!.drops).toEqual([]);
    expect(skipped.completed).toBe(true);
    expect(ui.onRest).toHaveBeenCalledWith(90);
    const restored = await ui.click(ui.button('Undo'));
    expect(restored.sets[2]!.drops).toHaveLength(1);
    expect(ui.onSetToggled).toHaveBeenLastCalledWith(false);
  });

  it('history without drops still renders (historic sessions)', async () => {
    const old = makeResult('chest-press-machine', [{ weight: 50, reps: 10 }], {
      prescriptionId: pressW1.id,
    });
    const ui = await render(pressW1, old);
    expect(ui.host.querySelectorAll('.check-btn')).toHaveLength(1);
  });
});

describe('timePerSide', () => {
  it('logs left and right holds separately and rests once, after the right side', async () => {
    const result = makeResult(
      'suitcase-carry',
      [
        { completed: false, weight: 30 },
        { completed: false, weight: 30 },
      ],
      { prescriptionId: carry.id, completed: false },
    );
    const ui = await render(carry, result);
    const labels = [...ui.host.querySelectorAll('input')].map((i) => i.getAttribute('aria-label'));
    expect(labels[0]).toMatch(/Left s/);
    expect(labels[1]).toMatch(/Right s/);
    const done = await ui.click(ui.checks()[0]);
    expect(ui.onRest).toHaveBeenCalledTimes(1);
    expect(ui.onRest).toHaveBeenCalledWith(60);
    expect(done.sets[0]!.completed).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { exercisePrescriptionSchema } from '@/types';
import type { ExercisePrescription, WorkoutDay } from '@/types';
import { makeResult, makeSession } from '@/test/factories';
import { nextUp, nextUpLine } from './nextUp';

function prescription(id: string, order: number, extra: Partial<ExercisePrescription> = {}) {
  return exercisePrescriptionSchema.parse({
    id,
    exerciseId: id,
    block: 'A',
    blockLabel: 'Block A',
    order,
    sets: 3,
    repsLow: 8,
    repsHigh: 12,
    restSeconds: 90,
    entryStyle: 'reps',
    ...extra,
  });
}

function day(prescriptions: ExercisePrescription[]): WorkoutDay {
  return {
    id: 'd1',
    weekNumber: 1,
    weekday: 'monday',
    dayType: 'upperA',
    title: 'Day',
    focus: '',
    estimatedMinutes: 60,
    prescriptions,
  };
}

const result = (id: string, done: number, total = 3, overrides = {}) =>
  makeResult(
    id,
    Array.from({ length: total }, (_, i) => ({ completed: i < done, weight: null })),
    { prescriptionId: id, completed: done === total, ...overrides },
  );

const none = () => null;

describe('nextUp', () => {
  it('continues the current exercise with its next set and load', () => {
    const session = makeSession({
      results: [result('bench', 1, 3, { recommendedWeight: 60 }), result('row', 0)],
    });
    const next = nextUp(
      day([prescription('bench', 1), prescription('row', 2)]),
      session,
      none,
      'kg',
    );
    expect(next).toMatchObject({ kind: 'set', detail: 'Set 2 of 3 · 8-12 reps · 60 kg' });
    expect(nextUpLine(next)).toMatch(/^Next set: /);
  });

  it('moves to the next exercise once every set is done, ignoring skipped ones', () => {
    const session = makeSession({
      results: [
        result('bench', 3),
        result('row', 0, 3, { skippedReason: 'pain' }),
        result('curl', 0, 2),
      ],
    });
    const next = nextUp(
      day([prescription('bench', 1), prescription('row', 2), prescription('curl', 3)]),
      session,
      none,
      'kg',
    );
    expect(next).toMatchObject({ kind: 'exercise', detail: 'Set 1 of 2 · 8-12 reps' });
    expect(nextUpLine(next)).toMatch(/^Next exercise: /);
  });

  it('walks a superset back to the first slot and uses the previous session load', () => {
    const a1 = prescription('pull', 1, { supersetKey: 'A', slot: 'A1' });
    const a2 = prescription('press', 2, { supersetKey: 'A', slot: 'A2' });
    const session = makeSession({ results: [result('pull', 1), result('press', 1)] });
    const previous = makeResult('pull', [{ weight: 20 }, { weight: 22.5 }]);
    const next = nextUp(day([a1, a2]), session, () => previous, 'kg');
    expect(next?.title).toMatch(/^A1 · /);
    expect(next?.detail).toBe('Set 2 of 3 · 8-12 reps · 22.5 kg');
  });

  it('returns null when the workout is done', () => {
    const session = makeSession({ results: [result('bench', 3)] });
    expect(nextUp(day([prescription('bench', 1)]), session, none, 'kg')).toBeNull();
  });
});

describe('nextUp with Phase 4 ramps and drops', () => {
  const dropSet = {
    setNumber: 3,
    drops: 1,
    reductionPercent: 25,
    repsLow: 8,
    repsHigh: 12,
    targetRir: 1,
    restBeforeDropSeconds: 0,
  };

  it('announces the drop on the working set that carries it', () => {
    const press = prescription('press', 1, { dropSet, weightIncrement: 5 });
    const session = makeSession({ results: [result('press', 2, 3, { recommendedWeight: 60 })] });
    const next = nextUp(day([press]), session, none, 'lb');
    expect(next?.detail).toBe('Set 3 of 3 · 8-12 reps · 60 lb · + Drop: 45 lb × 8-12');
  });

  it('puts an owed drop first, with no rest, ahead of the next superset slot', () => {
    const a1 = prescription('press', 1, { supersetKey: 'A', slot: 'A1', dropSet });
    const a2 = prescription('curl', 2, { supersetKey: 'A', slot: 'A2', sets: 2 });
    const press = makeResult(
      'press',
      [
        { completed: true, weight: 60 },
        { completed: true, weight: 60 },
        {
          completed: true,
          weight: 60,
          drops: [{ weight: 45, reps: null, rir: null, completed: false }],
        },
      ],
      { prescriptionId: 'press' },
    );
    const session = makeSession({ results: [press, result('curl', 2, 2)] });
    const next = nextUp(day([a1, a2]), session, none, 'lb');
    expect(next).toMatchObject({ kind: 'drop', detail: 'Drop: 45 lb × 8-12 · RIR 1' });
    expect(nextUpLine(next)).toBe('Drop set — no rest: A1 · press · Drop: 45 lb × 8-12 · RIR 1');
  });

  it('does not mention a drop in a week without one (historic and weeks 1-2)', () => {
    const press = prescription('press', 1, { dropSet: null });
    const session = makeSession({ results: [result('press', 2, 3, { recommendedWeight: 60 })] });
    expect(nextUp(day([press]), session, none, 'lb')?.detail).not.toMatch(/Drop/);
  });

  it('walks prescribed ramp steps with their ≈ weight and the rest after the last', () => {
    const squat = prescription('squat', 1, {
      rampSets: 3,
      rampPlan: [
        { reps: 12, percent: 40 },
        { reps: 6, percent: 65 },
        { reps: 3, percent: 80 },
      ],
      rampRestSeconds: 60,
      weightIncrement: 5,
    });
    const sets = (rampDone: number) =>
      makeResult(
        'squat',
        [
          ...[0, 1, 2].map((i) => ({ isWarmUp: true, completed: i < rampDone })),
          { completed: false, weight: 135 },
          { completed: false, weight: 135 },
          { completed: false, weight: 135 },
        ],
        { prescriptionId: 'squat', completed: false },
      );
    const at = (done: number) =>
      nextUp(day([squat]), makeSession({ results: [sets(done)] }), none, 'lb');
    expect(at(0)).toMatchObject({
      kind: 'ramp',
      detail: 'Warm-up 1 of 3 · 12 reps @ 40% ≈ 55 lb',
    });
    expect(at(2)?.detail).toBe('Warm-up 3 of 3 · 3 reps @ 80% ≈ 110 lb · then 60 s rest');
    expect(nextUpLine(at(2))).toMatch(/^Warm-up: squat · /);
    expect(at(3)).toMatchObject({ kind: 'exercise', detail: 'Set 1 of 3 · 8-12 reps · 135 lb' });
  });

  it('never routes to ramp rows of a program that only counts them', () => {
    const legacy = prescription('squat', 1, { rampSets: 1 });
    const session = makeSession({
      results: [
        makeResult('squat', [{ isWarmUp: true, completed: false }, { completed: false }], {
          prescriptionId: 'squat',
          completed: false,
        }),
      ],
    });
    expect(nextUp(day([legacy]), session, none, 'kg')?.kind).toBe('exercise');
  });
});

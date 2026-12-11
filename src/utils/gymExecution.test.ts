import { describe, expect, it } from 'vitest';
import { exercisePrescriptionSchema } from '@/types';
import type { DropSetPrescription } from '@/types';
import { makeResult, makeSet } from '@/test/factories';
import {
  completeDrop,
  dropApplies,
  dropLine,
  dropWeight,
  exerciseFinished,
  finishedWorkingSets,
  hasPendingDrop,
  newDrops,
  rampBaseWeight,
  rampRestAfter,
  rampStepLabel,
  rampStepWeight,
  roundToStep,
  segmentFinished,
} from './gymExecution';

const drop: DropSetPrescription = {
  setNumber: 3,
  drops: 1,
  reductionPercent: 25,
  repsLow: 8,
  repsHigh: 12,
  targetRir: 1,
  restBeforeDropSeconds: 0,
};

const prescription = (extra = {}) =>
  exercisePrescriptionSchema.parse({
    id: 'p',
    exerciseId: 'smith-machine-squat',
    block: 'S1',
    blockLabel: 'Squat',
    order: 1,
    sets: 3,
    restSeconds: 120,
    entryStyle: 'reps',
    ...extra,
  });

describe('roundToStep', () => {
  it('rounds to the load step, and to 0.5 without one', () => {
    expect(roundToStep(54, 5)).toBe(55);
    expect(roundToStep(52.4, 5)).toBe(50);
    expect(roundToStep(33.3, 2.5)).toBe(32.5);
    expect(roundToStep(33.3, null)).toBe(33.5);
  });
});

describe('ramp steps', () => {
  it('computes ≈ weight from the working weight, rounded to the step', () => {
    expect(rampStepWeight({ reps: 12, percent: 40 }, 135, 5)).toBe(55);
    expect(rampStepWeight({ reps: 6, percent: 65 }, 135, 5)).toBe(90);
    expect(rampStepWeight({ reps: 3, percent: 80 }, 135, 5)).toBe(110);
    expect(rampStepWeight({ reps: 5, percent: null }, 135, 5)).toBeNull();
    expect(rampStepWeight({ reps: 12, percent: 40 }, null, 5)).toBeNull();
  });

  it('labels "12 reps @ 40% ≈ X"', () => {
    expect(rampStepLabel({ reps: 12, percent: 40 }, 55, 'lb')).toBe('12 reps @ 40% ≈ 55 lb');
    expect(rampStepLabel({ reps: 12, percent: 40 }, null, 'lb')).toBe('12 reps @ 40%');
    expect(rampStepLabel({ reps: 5, percent: null }, null, 'lb')).toMatch(/^5 reps · easier/);
  });

  it('invents no rep count or % for a "light preparation set"', () => {
    expect(rampStepLabel({ reps: null, percent: null }, null, 'lb')).toBe(
      'Light set · easier than working sets',
    );
  });

  it('takes today’s working weight first, then the heaviest working set last time', () => {
    const previous = makeResult('x', [
      { weight: 40, isWarmUp: true },
      { weight: 120 },
      { weight: 130 },
    ]);
    const today = makeResult('x', [{ isWarmUp: true, completed: false }, { weight: null }]);
    expect(rampBaseWeight(today, previous)).toBe(130);
    const typed = makeResult('x', [{ isWarmUp: true }, { weight: 140 }]);
    expect(rampBaseWeight(typed, previous)).toBe(140);
    expect(rampBaseWeight(today, null)).toBeNull();
  });

  it('rests only after the LAST ramp set, and only before any working set', () => {
    const p = prescription({ rampSets: 3, rampRestSeconds: 60 });
    const ramp = (done: boolean[], working = false) => [
      ...done.map((completed) => makeSet({ isWarmUp: true, completed })),
      makeSet({ completed: working }),
    ];
    expect(rampRestAfter(p, ramp([true, false, false]))).toBe(0);
    expect(rampRestAfter(p, ramp([true, true, true]))).toBe(60);
    expect(rampRestAfter(p, ramp([true, true, true], true))).toBe(0);
    expect(rampRestAfter(prescription({ rampSets: 3 }), ramp([true, true, true]))).toBe(0);
  });
});

describe('drop segments', () => {
  it('applies only to the designated working set of a week that has one', () => {
    expect(dropApplies({ dropSet: drop }, 2)).toBe(true);
    expect(dropApplies({ dropSet: drop }, 1)).toBe(false);
    expect(dropApplies({ dropSet: null }, 2)).toBe(false);
    expect(dropApplies({}, 2)).toBe(false);
  });

  it('prefills weight × (1 − 25%) rounded to the load step', () => {
    expect(dropWeight(60, drop, 5)).toBe(45);
    expect(dropWeight(65, drop, 5)).toBe(50);
    expect(dropWeight(null, drop, 5)).toBeNull();
    expect(newDrops(60, drop, 5)).toEqual([
      { weight: 45, reps: null, rir: null, completed: false },
    ]);
    expect(newDrops(100, { ...drop, drops: 2 }, 5).map((d) => d.weight)).toEqual([75, 55]);
  });

  it('reads "Drop: 45 lb × 8-12"', () => {
    expect(dropLine(45, drop, 'lb')).toBe('Drop: 45 lb × 8-12');
    expect(dropLine(null, drop, 'kg')).toBe('Drop: -25% × 8-12');
  });

  it('a completed set with an owed drop is not finished; ticking the drop finishes it', () => {
    const set = makeSet({ completed: true, drops: newDrops(60, drop, 5) });
    expect(hasPendingDrop(set)).toBe(true);
    expect(segmentFinished(set)).toBe(false);
    const done = { ...set, drops: completeDrop(set.drops!, 0, drop, 5) };
    expect(segmentFinished(done)).toBe(true);
    // A skipped drop (empty list) and a historic set (no key) are finished too.
    expect(segmentFinished(makeSet({ drops: [] }))).toBe(true);
    expect(segmentFinished(makeSet())).toBe(true);
  });

  it('fills an empty later drop from the weight actually used', () => {
    const chain = [
      { weight: 70, reps: 10, rir: 1, completed: false },
      { weight: null, reps: null, rir: null, completed: false },
    ];
    expect(completeDrop(chain, 0, { ...drop, drops: 2 }, 5)[1]!.weight).toBe(55);
  });

  it('counts finished working sets and exercises with drops included', () => {
    const result = makeResult('x', [
      { isWarmUp: true },
      { completed: true },
      { completed: true, drops: [{ weight: 45, reps: null, rir: null, completed: false }] },
    ]);
    expect(finishedWorkingSets(result)).toBe(1);
    expect(exerciseFinished(result)).toBe(false);
    result.sets[2]!.drops![0]!.completed = true;
    expect(exerciseFinished(result)).toBe(true);
  });
});

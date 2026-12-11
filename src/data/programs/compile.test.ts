import { describe, expect, it } from 'vitest';
import { compileProgram } from './compile';

/** The smallest valid program; each test breaks exactly one thing. */
function program(overrides: Record<string, unknown> = {}) {
  return {
    id: 'hypertrophy-14wk',
    name: 'Test program',
    shortName: 'Test',
    description: '',
    idPrefix: 't',
    loadSteps: { kg: { cable: 2.5 }, lb: { cable: 5 } },
    days: [
      {
        weekday: 'monday',
        dayType: 'upperA',
        title: 'Upper A',
        focus: '',
        blocks: [
          {
            key: 'F',
            label: 'Finisher',
            superset: true,
            restSeconds: 60,
            exercises: [
              {
                exercise: 'cable-crunch',
                progression: 'double',
                sets: 3,
                reps: [10, 15],
                rir: [1, 2],
                loadStep: 'cable',
              },
              {
                exercise: 'cable-curl',
                progression: 'double',
                sets: 3,
                reps: [10, 15],
                rir: [1, 2],
                loadStep: 'cable',
              },
            ],
          },
        ],
      },
    ],
    weeks: [
      {
        phase: 'reload',
        title: 'Reload',
        focus: '',
        setCap: { main: 2, other: 2 },
        rir: [3, 3],
        rampSets: false,
      },
      { phase: 'hypertrophy', repeat: 3, title: 'Block week {n}', focus: '' },
    ],
    ...overrides,
  };
}

function withBlock(block: Record<string, unknown>) {
  const base = program();
  return { ...base, days: [{ ...base.days[0]!, blocks: [block] }] };
}

describe('compileProgram', () => {
  it('derives slots, superset key, order and rest from the block', () => {
    const [day] = compileProgram(program(), 'hypertrophy-14wk').buildWeeks()[1]!.days;
    expect(day!.prescriptions.map((p) => [p.slot, p.supersetKey, p.order, p.restSeconds])).toEqual([
      ['F1', 'upperA-F', 1, 0],
      ['F2', 'upperA-F', 2, 60],
    ]);
  });

  it('expands a repeated week into consecutive numbered weeks', () => {
    const weeks = compileProgram(program(), 'hypertrophy-14wk').buildWeeks();
    expect(weeks.map((w) => [w.weekNumber, w.title, w.blockWeek])).toEqual([
      [1, 'Reload', null],
      [2, 'Block week 1', 1],
      [3, 'Block week 2', 2],
      [4, 'Block week 3', 3],
    ]);
  });

  it('applies a week’s set cap and RIR override, and leaves full weeks alone', () => {
    const weeks = compileProgram(program(), 'hypertrophy-14wk').buildWeeks();
    const reload = weeks[0]!.days[0]!.prescriptions[0]!;
    const block = weeks[1]!.days[0]!.prescriptions[0]!;
    expect([reload.sets, reload.targetRirLow, reload.targetRirHigh]).toEqual([2, 3, 3]);
    expect([block.sets, block.targetRirLow, block.targetRirHigh]).toEqual([3, 1, 2]);
  });

  it('picks the load step for the unit the plan is built in', () => {
    const built = compileProgram(program(), 'hypertrophy-14wk');
    const step = (unit: 'kg' | 'lb') =>
      built.buildWeeks({ weightUnit: unit })[1]!.days[0]!.prescriptions[0]!.weightIncrement;
    expect(step('lb')).toBe(5);
    expect(step('kg')).toBe(2.5);
  });

  it('rejects a superset member that declares its own rest', () => {
    const bad = withBlock({
      key: 'A',
      label: 'Superset A',
      superset: true,
      restSeconds: 90,
      exercises: [
        { exercise: 'cable-crunch', sets: 3, reps: [10, 15], restSeconds: 30 },
        { exercise: 'cable-curl', sets: 3, reps: [10, 15] },
      ],
    });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(/take no rest of their own/);
  });

  it('rejects a superset with no rest on the block', () => {
    const bad = withBlock({
      key: 'A',
      label: 'Superset A',
      superset: true,
      exercises: [
        { exercise: 'cable-crunch', sets: 3, reps: [10, 15] },
        { exercise: 'cable-curl', sets: 3, reps: [10, 15] },
      ],
    });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(
      /needs `restSeconds` on the block/,
    );
  });

  it('names the exercise and where it is when an id is unknown', () => {
    const bad = withBlock({
      key: 'A',
      label: 'Main',
      restSeconds: 90,
      exercises: [{ exercise: 'romanian-deadlift', sets: 3, reps: [6, 10] }],
    });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(
      /unknown exercise "romanian-deadlift" \(upperA \/ A\)/,
    );
  });

  it('rejects a load step with no value in one of the units', () => {
    const bad = program({ loadSteps: { kg: { cable: 2.5 }, lb: {} } });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(/has no lb value/);
  });

  it('rejects a file registered under the wrong id', () => {
    expect(() => compileProgram(program(), 'movement-resilience')).toThrow(/registered as/);
  });

  it('rejects unknown keys, so a typo cannot be silently ignored', () => {
    const bad = withBlock({
      key: 'A',
      label: 'Main',
      restSeconds: 90,
      exercises: [{ exercise: 'cable-curl', sets: 3, reps: [10, 15], rest: 60 }],
    });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(/Unrecognized key/);
  });

  it('rejects a key lift the plan never trains, which would be a permanently empty row', () => {
    expect(() => compileProgram(program({ keyLifts: ['leg-press'] }), 'hypertrophy-14wk')).toThrow(
      /key lift "leg-press" is not prescribed/,
    );
  });
});

describe('compileProgram: Phase 4 fields', () => {
  const loaded = (extra: Record<string, unknown>) =>
    withBlock({
      key: 'S1',
      label: 'Chest press',
      restSeconds: 90,
      exercises: [
        {
          exercise: 'chest-press-machine',
          progression: 'double',
          sets: 3,
          reps: [8, 12],
          rir: [1, 2],
          loadStep: 'cable',
          ...extra,
        },
      ],
    });
  const dropSet = {
    weeks: [3, 4],
    setNumber: 3,
    drops: 1,
    reductionPercent: 25,
    reps: [8, 12],
    restBeforeDropSeconds: 0,
    rir: [1, 1],
  };

  it('compiles a ramp plan, its count and the rest after it', () => {
    const built = compileProgram(
      loaded({
        ramp: [
          { reps: 12, percent: 40 },
          { reps: 6, percent: 65 },
          { reps: 3, percent: 80 },
        ],
        rampRestSeconds: 60,
      }),
      'hypertrophy-14wk',
    ).buildWeeks();
    const block = built[1]!.days[0]!.prescriptions[0]!;
    expect(block.rampSets).toBe(3);
    expect(block.rampPlan).toEqual([
      { reps: 12, percent: 40 },
      { reps: 6, percent: 65 },
      { reps: 3, percent: 80 },
    ]);
    expect(block.rampRestSeconds).toBe(60);
    // The reload week suppresses ramps: no plan, no rest after one.
    const reload = built[0]!.days[0]!.prescriptions[0]!;
    expect([reload.rampSets, reload.rampPlan, reload.rampRestSeconds]).toEqual([
      0,
      undefined,
      undefined,
    ]);
  });

  it('keeps an unloaded ramp step with a note and no percentage', () => {
    const built = compileProgram(
      loaded({ ramp: [{ reps: 5, note: 'More assistance' }] }),
      'hypertrophy-14wk',
    ).buildWeeks();
    expect(built[1]!.days[0]!.prescriptions[0]!.rampPlan).toEqual([
      { reps: 5, percent: null, note: 'More assistance' },
    ]);
  });

  it('rejects a ramp count that contradicts the ramp plan', () => {
    expect(() =>
      compileProgram(loaded({ ramp: [{ reps: 5, percent: 50 }], rampSets: 2 }), 'hypertrophy-14wk'),
    ).toThrow(/rampSets/);
  });

  it('compiles a drop set only in its weeks, and never when the set was capped away', () => {
    const weeks = compileProgram(loaded({ dropSet }), 'hypertrophy-14wk').buildWeeks();
    // Week 1 is the reload week capped to 2 sets; week 2 is not listed.
    expect(weeks.map((w) => w.days[0]!.prescriptions[0]!.dropSet ?? null)).toEqual([
      null,
      null,
      {
        setNumber: 3,
        drops: 1,
        reductionPercent: 25,
        repsLow: 8,
        repsHigh: 12,
        targetRir: 1,
        restBeforeDropSeconds: 0,
      },
      expect.objectContaining({ setNumber: 3 }),
    ]);
  });

  it('rejects rest before a drop, a drop beyond the working sets, or past the schedule', () => {
    expect(() =>
      compileProgram(
        loaded({ dropSet: { ...dropSet, restBeforeDropSeconds: 10 } }),
        'hypertrophy-14wk',
      ),
    ).toThrow(/restBeforeDropSeconds must be 0/);
    expect(() =>
      compileProgram(loaded({ dropSet: { ...dropSet, setNumber: 4 } }), 'hypertrophy-14wk'),
    ).toThrow(/exceeds the 3 working sets/);
    expect(() =>
      compileProgram(loaded({ dropSet: { ...dropSet, weeks: [5] } }), 'hypertrophy-14wk'),
    ).toThrow(/beyond the 4-week schedule/);
  });

  it('rejects a drop set on an unloaded movement', () => {
    const bad = withBlock({
      key: 'S1',
      label: 'Knee raise',
      restSeconds: 60,
      exercises: [{ exercise: 'decline-knee-raise', sets: 3, reps: [12, 15], dropSet }],
    });
    expect(() => compileProgram(bad, 'hypertrophy-14wk')).toThrow(/not externally loaded/);
  });

  it('compiles an interval session and requires the intervals entry style with it', () => {
    const intervals = {
      warmUpSeconds: 300,
      cycles: 5,
      work: { seconds: 180, label: 'Fast walk', rpe: [6, 7] },
      recover: { seconds: 180, label: 'Recovery walk', rpe: [3, 4] },
      coolDownSeconds: 300,
    };
    const walk = (extra: Record<string, unknown>) =>
      withBlock({
        key: 'W',
        label: 'Walk',
        exercises: [
          { exercise: 'japanese-interval-walk', sets: 1, restSeconds: 0, intervals, ...extra },
        ],
      });
    const [p] = compileProgram(
      walk({ entryStyle: 'intervals' }),
      'hypertrophy-14wk',
    ).buildWeeks()[1]!.days[0]!.prescriptions;
    expect(p!.intervals).toEqual({
      warmUpSeconds: 300,
      cycles: 5,
      work: { seconds: 180, label: 'Fast walk', rpeLow: 6, rpeHigh: 7 },
      recover: { seconds: 180, label: 'Recovery walk', rpeLow: 3, rpeHigh: 4 },
      coolDownSeconds: 300,
    });
    expect(() => compileProgram(walk({}), 'hypertrophy-14wk')).toThrow(/must be used together/);
  });

  it('carries an optional fixed start date and rejects a malformed one', () => {
    expect(compileProgram(program({ startDate: '2026-12-14' }), 'hypertrophy-14wk').startDate).toBe(
      '2026-12-14',
    );
    expect(compileProgram(program(), 'hypertrophy-14wk').startDate).toBeUndefined();
    expect(() => compileProgram(program({ startDate: '14/12/2026' }), 'hypertrophy-14wk')).toThrow(
      /yyyy-MM-dd/,
    );
  });

  it('accepts the new full-body and cardio day slots', () => {
    const base = program();
    const days = (['fullA', 'cardioA', 'fullB', 'cardioB', 'fullC'] as const).map((dayType, i) => ({
      ...base.days[0]!,
      weekday: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'][i],
      dayType,
    }));
    const built = compileProgram({ ...base, days }, 'hypertrophy-14wk');
    expect(built.dayLabels.fullA).toBe('Upper A');
    expect(built.buildWeeks()[0]!.days.map((d) => d.dayType)).toEqual([
      'fullA',
      'cardioA',
      'fullB',
      'cardioB',
      'fullC',
    ]);
  });
});

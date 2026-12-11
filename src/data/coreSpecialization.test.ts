import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addDays, format } from 'date-fns';
import type { ExercisePrescription, WorkoutDay } from '@/types';
import { PROGRAMS, estimateSessionMinutes, supersetGroups } from './programs';
import coreJson from './programs/definitions/core-specialization-9wk.json';
import importableCopy from '../../docs/phase4-core-specialization.json';
import { EXERCISES, EXERCISE_BY_ID } from './exercises';
import { getVideo } from './exerciseVideos';
import { intervalTotalSeconds } from './programs/timing';
import { db } from '@/db/db';
import {
  createPlanFromProgram,
  createSession,
  ensureSeeded,
  getPlans,
  initialStartDate,
  parseIsoDate,
} from '@/db/repository';
import { importPlan } from '@/utils/planImport';
import { makeResult } from '@/test/factories';

/**
 * Phase 4 — Core Specialization & Athletic Conditioning. Every check from the
 * owner's brief §14 "Validation" and the implementation spec §5, plus the exact
 * per-day order, prescriptions and weekly per-muscle volume (§11).
 */

const program = PROGRAMS['core-specialization-9wk'];
const weeks = program.buildWeeks();
const GYM = ['fullA', 'fullB', 'fullC'] as const;
const CARDIO = ['cardioA', 'cardioB'] as const;

const isGym = (d: WorkoutDay) => (GYM as readonly string[]).includes(d.dayType);
const isCardio = (d: WorkoutDay) => (CARDIO as readonly string[]).includes(d.dayType);
/** Resistance working sets: finishers (the backward walk) and walks are not counted. */
const working = (d: WorkoutDay) => d.prescriptions.filter((p) => p.role !== 'finisher');
const workingSets = (d: WorkoutDay) => working(d).reduce((sum, p) => sum + p.sets, 0);
const day = (week: number, dayType: string) =>
  weeks[week - 1]!.days.find((d) => d.dayType === dayType)!;
const all = weeks.flatMap((w) => w.days.flatMap((d) => d.prescriptions));

describe('core specialization 9: program configuration', () => {
  it('is registered with its name, start date and nine weeks', () => {
    expect(program.id).toBe('core-specialization-9wk');
    expect(program.name).toBe('Phase 4 — Core Specialization & Athletic Conditioning');
    expect(program.startDate).toBe('2026-12-14');
    expect(program.weekCount).toBe(9);
    expect(weeks).toHaveLength(9);
  });

  it('ends on Friday 12 February 2027', () => {
    const lastFriday = addDays(parseIsoDate(program.startDate!), 8 * 7 + 4);
    expect(format(lastFriday, 'yyyy-MM-dd')).toBe('2027-02-12');
  });

  it('has no deload, reload or introductory weeks', () => {
    expect(weeks.every((w) => w.phase === 'base')).toBe(true);
    expect(coreJson.weeks).toHaveLength(1);
    expect(coreJson.weeks[0]).toMatchObject({ phase: 'base', repeat: 9 });
    expect(weeks.map((w) => w.title)).toEqual(Array.from({ length: 9 }, (_, i) => `Week ${i + 1}`));
  });

  it('runs exactly 27 resistance sessions and 18 interval walks', () => {
    const days = weeks.flatMap((w) => w.days);
    expect(days.filter(isGym)).toHaveLength(27);
    expect(days.filter(isCardio)).toHaveLength(18);
    expect(days).toHaveLength(45);
  });

  it('maps the weekly schedule Mon A / Tue walk / Wed B / Thu walk / Fri C', () => {
    for (const week of weeks) {
      expect(week.days.map((d) => [d.weekday, d.dayType, d.title])).toEqual([
        ['monday', 'fullA', 'Full Body A — Anterior Core'],
        ['tuesday', 'cardioA', 'Japanese Interval Walking — Tuesday'],
        ['wednesday', 'fullB', 'Full Body B — Anti-Rotation'],
        ['thursday', 'cardioB', 'Japanese Interval Walking — Thursday'],
        ['friday', 'fullC', 'Full Body C — Posterior Core'],
      ]);
    }
  });

  it('has the 10 min general warm-up checklist item', () => {
    expect(program.warmUp).toEqual([
      { id: 'general-warm-up', label: 'General warm-up & mobility — 10 min' },
    ]);
  });

  it('paces the estimate at 4 s/rep with a 30 s superset transition', () => {
    expect(coreJson.timing).toEqual({
      secondsPerRep: 4,
      transitionSeconds: 30,
      intraSupersetSeconds: 30,
    });
  });
});

/* ------------------------------------------------------------------ */
/* Exact order and prescription                                        */
/* ------------------------------------------------------------------ */

type Row = [
  slot: string,
  exercise: string,
  sets: number,
  low: number | undefined,
  high: number | undefined,
  rest: number,
];
const row = (p: ExercisePrescription): Row => [
  p.slot ?? p.block,
  p.exerciseId,
  p.sets,
  p.repsLow ?? p.durationSecondsLow,
  p.repsHigh ?? p.durationSecondsHigh,
  p.restSeconds,
];

const EXPECTED: Record<(typeof GYM)[number], Row[]> = {
  fullA: [
    ['S1', 'smith-machine-squat', 3, 8, 10, 120],
    ['S2', 'band-assisted-pull-up', 3, 4, 8, 120],
    ['A1', 'chest-press-machine', 3, 8, 12, 0],
    ['A2', 'lying-leg-curl', 2, 10, 15, 90],
    ['B1', 'decline-knee-raise', 2, 12, 15, 0],
    ['B2', 'standing-calf-raise', 2, 12, 20, 60],
    ['S3', 'suitcase-carry', 2, 30, 45, 60],
    ['F', 'backward-treadmill-walk', 1, 480, 480, 0],
  ],
  fullB: [
    ['S1', 'leg-press', 3, 8, 12, 120],
    ['A1', 'seated-cable-row', 3, 8, 12, 0],
    ['A2', 'seated-dumbbell-shoulder-press', 2, 8, 12, 90],
    ['S2', 'hip-thrust', 2, 10, 12, 90],
    ['B1', 'cable-crunch', 2, 10, 15, 0],
    ['B2', 'tibialis-raise', 2, 15, 20, 60],
    ['S3', 'pallof-press', 2, 10, 12, 60],
    ['F', 'backward-treadmill-walk', 1, 480, 480, 0],
  ],
  fullC: [
    ['S1', 'band-assisted-pull-up', 3, 6, 10, 120],
    ['S2', 'incline-dumbbell-press', 3, 8, 12, 90],
    ['A1', 'step-up', 2, 10, 10, 0],
    ['A2', 'lying-leg-curl', 3, 10, 15, 90],
    ['B1', 'cable-face-pull', 2, 12, 15, 0],
    ['B2', 'back-extension', 2, 10, 12, 60],
    ['S3', 'side-plank', 2, 30, 45, 60],
    ['F', 'backward-treadmill-walk', 1, 480, 480, 0],
  ],
};

describe('core specialization 9: exact execution order', () => {
  for (const dayType of GYM) {
    it(`${dayType}: blocks, exercises, sets, reps and rest match the brief in every week`, () => {
      for (let w = 1; w <= 9; w += 1) {
        expect(day(w, dayType).prescriptions.map(row), `week ${w}`).toEqual(EXPECTED[dayType]);
      }
    });
  }

  it('numbers prescriptions in execution order', () => {
    for (const d of weeks.flatMap((w) => w.days)) {
      expect(d.prescriptions.map((p) => p.order)).toEqual(d.prescriptions.map((_, i) => i + 1));
    }
  });

  it('ends every gym day with the 8 min backward treadmill walk', () => {
    for (const d of weeks.flatMap((w) => w.days).filter(isGym)) {
      const last = d.prescriptions[d.prescriptions.length - 1]!;
      expect([last.exerciseId, last.role, last.durationSecondsHigh, last.entryStyle]).toEqual([
        'backward-treadmill-walk',
        'finisher',
        480,
        'treadmill',
      ]);
      expect(d.prescriptions.filter((p) => p.role === 'finisher')).toHaveLength(1);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Supersets and rest                                                  */
/* ------------------------------------------------------------------ */

describe('core specialization 9: supersets', () => {
  it('has exactly six superset groups per week, two per gym day', () => {
    for (const week of weeks) {
      const keys = new Set(
        week.days.flatMap((d) => d.prescriptions.map((p) => p.supersetKey).filter(Boolean)),
      );
      expect(keys.size).toBe(6);
      for (const d of week.days.filter(isGym)) {
        expect(new Set(d.prescriptions.map((p) => p.supersetKey).filter(Boolean)).size).toBe(2);
      }
    }
  });

  it('prescribes no rest between paired members, and group rest after the last', () => {
    for (const d of weeks.flatMap((w) => w.days)) {
      const groups = new Map<string, ExercisePrescription[]>();
      for (const p of d.prescriptions) {
        if (p.supersetKey) groups.set(p.supersetKey, [...(groups.get(p.supersetKey) ?? []), p]);
      }
      for (const members of groups.values()) {
        expect(members).toHaveLength(2);
        expect(members[0]!.restSeconds).toBe(0);
        expect(members[1]!.restSeconds).toBeGreaterThan(0);
      }
    }
  });

  it('pairs only the shared rounds when set counts differ (3 + 2)', () => {
    const pairs = (dayType: string, key: string) =>
      day(3, dayType)
        .prescriptions.filter((p) => p.supersetKey === `${dayType}-${key}`)
        .map((p) => p.sets);
    expect(pairs('fullA', 'A')).toEqual([3, 2]);
    expect(pairs('fullB', 'A')).toEqual([3, 2]);
    expect(pairs('fullC', 'A')).toEqual([2, 3]);
    for (const dayType of GYM) expect(pairs(dayType, 'B')).toEqual([2, 2]);
  });

  it('groups the day into the performed units the time estimate walks', () => {
    const units = supersetGroups(day(1, 'fullA').prescriptions).map((g) =>
      g.map((p) => p.exerciseId),
    );
    expect(units).toEqual([
      ['smith-machine-squat'],
      ['band-assisted-pull-up'],
      ['chest-press-machine', 'lying-leg-curl'],
      ['decline-knee-raise', 'standing-calf-raise'],
      ['suitcase-carry'],
      ['backward-treadmill-walk'],
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* Drop sets                                                           */
/* ------------------------------------------------------------------ */

describe('core specialization 9: drop sets', () => {
  const drops = weeks.flatMap((w) =>
    w.days.flatMap((d) =>
      d.prescriptions
        .filter((p) => p.dropSet != null)
        .map((p) => ({ week: w.weekNumber, dayType: d.dayType, p })),
    ),
  );

  it('schedules exactly 14 drop segments: weeks 3-9, Monday chest press and Friday leg curl', () => {
    expect(drops).toHaveLength(14);
    expect(drops.map((d) => [d.week, d.dayType, d.p.exerciseId])).toEqual(
      [3, 4, 5, 6, 7, 8, 9].flatMap((week) => [
        [week, 'fullA', 'chest-press-machine'],
        [week, 'fullC', 'lying-leg-curl'],
      ]),
    );
  });

  it('drops 25% after working set 3 for 8-12 reps at ~1 RIR with no rest before it', () => {
    for (const { p } of drops) {
      expect(p.dropSet).toEqual({
        setNumber: 3,
        drops: 1,
        reductionPercent: 25,
        repsLow: 8,
        repsHigh: 12,
        targetRir: 1,
        restBeforeDropSeconds: 0,
      });
      expect(p.dropSet!.setNumber).toBeLessThanOrEqual(p.sets);
    }
  });

  it('has no drop in weeks 1-2, and never on the Monday leg curl', () => {
    for (const w of [1, 2]) {
      expect(
        day(w, 'fullA').prescriptions.find((p) => p.exerciseId === 'chest-press-machine')!.dropSet,
      ).toBeNull();
      expect(
        day(w, 'fullC').prescriptions.find((p) => p.exerciseId === 'lying-leg-curl')!.dropSet,
      ).toBeNull();
    }
    for (let w = 1; w <= 9; w += 1) {
      const mondayCurl = day(w, 'fullA').prescriptions.find(
        (p) => p.exerciseId === 'lying-leg-curl',
      )!;
      expect(mondayCurl.dropSet ?? null).toBeNull();
    }
  });

  it('never drops on squats, leg press, pull-ups, crunches, back extensions, Pallof, carries or planks', () => {
    const never = [
      'smith-machine-squat',
      'leg-press',
      'band-assisted-pull-up',
      'cable-crunch',
      'back-extension',
      'pallof-press',
      'suitcase-carry',
      'side-plank',
    ];
    expect(all.filter((p) => never.includes(p.exerciseId) && p.dropSet != null)).toEqual([]);
    expect(day(5, 'fullB').prescriptions.some((p) => p.dropSet != null)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Warm-up ramps                                                        */
/* ------------------------------------------------------------------ */

describe('core specialization 9: warm-up ramps', () => {
  const FULL = [
    { reps: 12, percent: 40 },
    { reps: 6, percent: 65 },
    { reps: 3, percent: 80 },
  ];
  const ramp = (dayType: string, id: string) =>
    day(4, dayType).prescriptions.find((p) => p.exerciseId === id)!;
  const strip = (p: ExercisePrescription) =>
    p.rampPlan?.map(({ reps, percent }) => ({ reps, percent }));

  it('ramps the squat and leg press 12 @ 40%, 6 @ 65%, 3 @ 80%', () => {
    expect(strip(ramp('fullA', 'smith-machine-squat'))).toEqual(FULL);
    expect(strip(ramp('fullB', 'leg-press'))).toEqual(FULL);
  });

  it('ramps the incline press 12 @ 40%, 6 @ 65%', () => {
    expect(strip(ramp('fullC', 'incline-dumbbell-press'))).toEqual(FULL.slice(0, 2));
  });

  it('gives each pull-up day one easy ramp set with more assistance (no percentage)', () => {
    for (const dayType of ['fullA', 'fullC']) {
      const p = ramp(dayType, 'band-assisted-pull-up');
      expect(p.rampPlan).toHaveLength(1);
      expect(p.rampPlan![0]!.percent).toBeNull();
      expect(p.rampPlan![0]!.note).toMatch(/more assistance/i);
    }
  });

  it('gives Wednesday’s row, shoulder press and hip thrust one light prep set (hip thrust x10)', () => {
    for (const id of ['seated-cable-row', 'seated-dumbbell-shoulder-press', 'hip-thrust']) {
      expect(ramp('fullB', id).rampPlan, id).toHaveLength(1);
    }
    expect(ramp('fullB', 'hip-thrust').rampPlan![0]!.reps).toBe(10);
  });

  it('rests 60 s after the last ramp set, keeps the count in step, and ramps nothing else', () => {
    const ramped = all.filter((p) => (p.rampSets ?? 0) > 0);
    expect(new Set(ramped.map((p) => p.exerciseId))).toEqual(
      new Set([
        'smith-machine-squat',
        'band-assisted-pull-up',
        'leg-press',
        'seated-cable-row',
        'seated-dumbbell-shoulder-press',
        'hip-thrust',
        'incline-dumbbell-press',
      ]),
    );
    for (const p of ramped) {
      expect(p.rampRestSeconds).toBe(60);
      expect(p.rampSets).toBe(p.rampPlan!.length);
    }
    expect(all.filter((p) => !p.rampSets).every((p) => p.rampRestSeconds == null)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Intensity, progression, technique                                   */
/* ------------------------------------------------------------------ */

describe('core specialization 9: intensity and progression', () => {
  const CORE = [
    'decline-knee-raise',
    'cable-crunch',
    'pallof-press',
    'suitcase-carry',
    'side-plank',
  ];
  const rir = (p: ExercisePrescription) => [p.targetRirLow, p.targetRirHigh];

  it('targets 1-2 RIR on compounds and isolation, 2-3 on core, 3 on the back extension', () => {
    for (const p of all.filter((p) => p.role !== 'finisher' && p.entryStyle !== 'intervals')) {
      const expected =
        p.exerciseId === 'back-extension' ? [3, 3] : CORE.includes(p.exerciseId) ? [2, 3] : [1, 2];
      expect(rir(p), p.exerciseId).toEqual(expected);
    }
  });

  it('uses the prescribed progression rule for every exercise', () => {
    const expected: Record<string, string> = {
      'smith-machine-squat': 'double',
      'band-assisted-pull-up': 'bandAssist',
      'chest-press-machine': 'double',
      'lying-leg-curl': 'double',
      'decline-knee-raise': 'reps',
      'standing-calf-raise': 'double',
      'suitcase-carry': 'time',
      'leg-press': 'double',
      'seated-cable-row': 'double',
      'seated-dumbbell-shoulder-press': 'double',
      'hip-thrust': 'double',
      'cable-crunch': 'reps',
      'tibialis-raise': 'reps',
      'pallof-press': 'reps',
      'incline-dumbbell-press': 'double',
      'step-up': 'double',
      'cable-face-pull': 'double',
      'back-extension': 'reps',
      'side-plank': 'time',
      'backward-treadmill-walk': 'fixed',
      'japanese-interval-walk': 'fixed',
    };
    for (const p of all) expect(p.progressionType, p.exerciseId).toBe(expected[p.exerciseId]);
  });

  it('gives every double-progression exercise its smallest load step', () => {
    for (const p of all.filter((p) => p.progressionType === 'double')) {
      expect(p.weightIncrement, p.exerciseId).toBeGreaterThan(0);
    }
    const lb = coreJson.loadSteps.lb;
    expect(lb).toEqual({ dumbbell: 5, machine: 5, cable: 5, legPress: 10 });
  });

  it('tracks the assistance band on the pull-up rather than load', () => {
    for (const p of all.filter((p) => p.exerciseId === 'band-assisted-pull-up')) {
      expect([p.recommendedBand, p.weightIncrement]).toEqual(['medium', null]);
      expect(p.notes).toMatch(/Do not reduce assistance every week/);
    }
  });

  it('tracks unilateral work per side', () => {
    const style = (id: string) => all.find((p) => p.exerciseId === id)!;
    for (const id of ['suitcase-carry', 'side-plank']) {
      expect([style(id).entryStyle, style(id).perSide]).toEqual(['timePerSide', true]);
    }
    for (const id of ['pallof-press', 'step-up']) {
      expect([style(id).entryStyle, style(id).perSide]).toEqual(['repsPerSide', true]);
    }
  });

  it('carries the technique notes from the brief', () => {
    const note = (id: string) => all.find((p) => p.exerciseId === id)!.notes ?? '';
    expect(note('incline-dumbbell-press')).toMatch(/30°/);
    expect(note('step-up')).toMatch(/Supported step-up/);
    expect(note('back-extension')).toMatch(/Neutral spine/i);
    expect(note('back-extension')).toMatch(/never hyperextend/i);
    expect(note('pallof-press')).toMatch(/2 seconds/);
    expect(note('suitcase-carry')).toMatch(/upright/i);
    expect(note('decline-knee-raise')).toMatch(/not the captain's chair/);
  });
});

/* ------------------------------------------------------------------ */
/* Volume                                                              */
/* ------------------------------------------------------------------ */

describe('core specialization 9: weekly volume', () => {
  it('has 17 / 16 / 17 working sets and exactly 50 a week, excluding finishers and walks', () => {
    for (const week of weeks) {
      expect(GYM.map((t) => workingSets(week.days.find((d) => d.dayType === t)!))).toEqual([
        17, 16, 17,
      ]);
      expect(week.days.filter(isGym).reduce((sum, d) => sum + workingSets(d), 0)).toBe(50);
    }
  });

  it('matches the §11 direct working sets per muscle group', () => {
    const MUSCLES: Record<string, string[]> = {
      chest: ['chest-press-machine', 'incline-dumbbell-press'],
      back: ['band-assisted-pull-up', 'seated-cable-row'],
      quadriceps: ['smith-machine-squat', 'leg-press', 'step-up'],
      hamstrings: ['lying-leg-curl'],
      glutes: ['hip-thrust'],
      shoulders: ['seated-dumbbell-shoulder-press', 'cable-face-pull'],
      calves: ['standing-calf-raise'],
      tibialis: ['tibialis-raise'],
      anteriorAbs: ['decline-knee-raise', 'cable-crunch'],
      obliquesLateral: ['suitcase-carry', 'side-plank'],
      antiRotation: ['pallof-press'],
      posteriorCore: ['back-extension'],
    };
    const totals: Record<string, number> = {};
    for (const d of weeks[0]!.days.filter(isGym)) {
      for (const p of working(d)) totals[p.exerciseId] = (totals[p.exerciseId] ?? 0) + p.sets;
    }
    const volume = Object.fromEntries(
      Object.entries(MUSCLES).map(([m, ids]) => [
        m,
        ids.reduce((s, id) => s + (totals[id] ?? 0), 0),
      ]),
    );
    expect(volume).toEqual({
      chest: 6,
      back: 9,
      quadriceps: 8,
      hamstrings: 5,
      glutes: 2,
      shoulders: 4,
      calves: 2,
      tibialis: 2,
      anteriorAbs: 4,
      obliquesLateral: 4,
      antiRotation: 2,
      posteriorCore: 2,
    });
    // Every working exercise is attributed to exactly one group, so the map is the whole 50.
    const mapped = Object.values(MUSCLES).flat();
    expect(new Set(mapped).size).toBe(mapped.length);
    expect(Object.keys(totals).sort()).toEqual([...mapped].sort());
  });
});

/* ------------------------------------------------------------------ */
/* Interval walking                                                    */
/* ------------------------------------------------------------------ */

describe('core specialization 9: Japanese interval walking', () => {
  it('runs 5 min warm-up, 5 x (3 min fast RPE 6-7 / 3 min recovery RPE 3-4), 5 min cool-down = 40 min', () => {
    for (const d of weeks.flatMap((w) => w.days).filter(isCardio)) {
      expect(d.prescriptions).toHaveLength(1);
      const walk = d.prescriptions[0]!;
      expect([walk.exerciseId, walk.entryStyle, walk.sets, walk.restSeconds]).toEqual([
        'japanese-interval-walk',
        'intervals',
        1,
        0,
      ]);
      expect(walk.intervals).toEqual({
        warmUpSeconds: 300,
        cycles: 5,
        work: { seconds: 180, label: 'Fast walk', rpeLow: 6, rpeHigh: 7 },
        recover: { seconds: 180, label: 'Recovery walk', rpeLow: 3, rpeHigh: 4 },
        coolDownSeconds: 300,
      });
      expect(intervalTotalSeconds(walk)).toBe(40 * 60);
      expect(d.estimatedMinutes).toBe(40);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Restrictions and the library                                        */
/* ------------------------------------------------------------------ */

describe('core specialization 9: restrictions and library', () => {
  const ids = new Set(all.map((p) => p.exerciseId));

  it('has no deadlifts, chest-supported rows, seated leg curls or hanging leg raises', () => {
    expect([...ids].filter((id) => /deadlift|rdl/i.test(id))).toEqual([]);
    for (const banned of ['chest-supported-row', 'seated-leg-curl', 'captains-chair-leg-raise']) {
      expect(ids.has(banned), banned).toBe(false);
    }
  });

  it('has no duplicate exercise definitions in the library', () => {
    expect(new Set(EXERCISES.map((e) => e.id)).size).toBe(EXERCISES.length);
    const names = EXERCISES.map((e) => e.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
  });

  it('reuses existing exercises and adds only the five new ones', () => {
    const added = [
      'seated-cable-row',
      'decline-knee-raise',
      'back-extension',
      'side-plank',
      'japanese-interval-walk',
    ];
    for (const id of added) expect(EXERCISE_BY_ID[id], id).toBeDefined();
    expect(EXERCISE_BY_ID['side-plank']!.entryStyle).toBe('timePerSide');
    expect(EXERCISE_BY_ID['japanese-interval-walk']!.entryStyle).toBe('intervals');
    expect(EXERCISE_BY_ID['decline-knee-raise']!.equipment).toEqual(['Decline bench']);
    // Assisted pull-up, kneeling cable crunch, face pull and supported step-up are reused.
    for (const id of ['band-assisted-pull-up', 'cable-crunch', 'cable-face-pull', 'step-up']) {
      expect(ids.has(id), id).toBe(true);
    }
  });

  it('links every prescribed exercise to a demonstration (unverified search for new ones)', () => {
    for (const id of ids) expect(getVideo(id), id).toBeDefined();
    for (const id of ['seated-cable-row', 'decline-knee-raise', 'back-extension', 'side-plank']) {
      expect(getVideo(id)!.verified).toBe(false);
    }
    expect(getVideo('japanese-interval-walk')!.verified).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Session length                                                      */
/* ------------------------------------------------------------------ */

describe('core specialization 9: session length', () => {
  const resistanceMinutes = (d: WorkoutDay) => estimateSessionMinutes(working(d), coreJson.timing);

  it('estimates 40-50 min of resistance training per gym day, rests unshortened', () => {
    const report: string[] = [];
    for (const week of [weeks[0]!, weeks[2]!]) {
      for (const d of week.days.filter(isGym)) {
        const minutes = resistanceMinutes(d);
        report.push(
          `week ${week.weekNumber} ${d.dayType}: resistance ${minutes} min, ` +
            `+ backward walk = ${d.estimatedMinutes} min, + 10 min warm-up = ${d.estimatedMinutes + 10} min`,
        );
        expect(minutes, `${d.dayType} week ${week.weekNumber}`).toBeGreaterThanOrEqual(40);
        expect(minutes, `${d.dayType} week ${week.weekNumber}`).toBeLessThanOrEqual(50);
        expect(d.estimatedMinutes + 10).toBeGreaterThanOrEqual(58);
        expect(d.estimatedMinutes + 10).toBeLessThanOrEqual(68);
      }
    }
    console.info(`[phase 4 estimates]\n${report.join('\n')}`);
  });

  it('charges the drop segments from week 3', () => {
    expect(resistanceMinutes(day(3, 'fullA'))).toBeGreaterThan(resistanceMinutes(day(1, 'fullA')));
    expect(resistanceMinutes(day(3, 'fullB'))).toBe(resistanceMinutes(day(1, 'fullB')));
  });
});

/* ------------------------------------------------------------------ */
/* Plans, import, history                                              */
/* ------------------------------------------------------------------ */

describe('core specialization 9: creating plans', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 11, 9, 0));
    await Promise.all([
      db.plans.clear(),
      db.sessions.clear(),
      db.settings.clear(),
      db.meta.clear(),
      db.bodyComposition.clear(),
    ]);
    await ensureSeeded();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a fixed start while it is ahead, and falls back to next Monday once it has passed', () => {
    expect(initialStartDate('2026-12-14', new Date(2026, 11, 11))).toBe('2026-12-14');
    expect(initialStartDate('2026-12-14', new Date(2026, 11, 14))).toBe('2026-12-14');
    expect(initialStartDate('2026-12-14', new Date(2027, 0, 6))).toBe('2027-01-11');
    expect(initialStartDate(undefined, new Date(2026, 11, 11))).toBe('2026-12-14');
  });

  it('creates the built-in plan starting 14 Dec 2026', async () => {
    const plan = await createPlanFromProgram('core-specialization-9wk');
    expect(plan.startDate).toBe('2026-12-14');
    expect(plan.weeks).toHaveLength(9);
    expect(plan.pausePeriods).toEqual([]);
  });

  it('ships an importable copy identical to the built-in definition', async () => {
    expect(importableCopy).toEqual(coreJson);
    const plan = await importPlan(structuredClone(importableCopy));
    expect(plan.programId).toBe('custom');
    expect(plan.startDate).toBe('2026-12-14');
    expect(plan.weeks).toHaveLength(9);
    expect(plan.weeks[0]!.days[0]!.prescriptions.map((p) => p.exerciseId)).toEqual(
      EXPECTED.fullA.map((r) => r[1]),
    );
    // Imported ids are isolated from the built-in program's.
    expect(plan.weeks[0]!.days[0]!.id.startsWith('cs9-')).toBe(false);
    expect(plan.weeks[2]!.days[0]!.prescriptions[2]!.dropSet?.setNumber).toBe(3);
  });

  it('leaves existing plans and their workout history untouched', async () => {
    const before = await getPlans();
    const existing = before[0]!;
    const session = await createSession(existing, existing.weeks[0]!.days[0]!, {});
    await db.sessions.put({
      ...session,
      status: 'completed',
      results: [makeResult('band-assisted-pull-up', [{ reps: 6 }])],
    });
    const savedSession = await db.sessions.get(session.id);

    await createPlanFromProgram('core-specialization-9wk');

    const after = await getPlans();
    expect(after).toHaveLength(before.length + 1);
    expect(after.find((p) => p.id === existing.id)).toEqual(existing);
    expect(await db.sessions.get(session.id)).toEqual(savedSession);
  });
});

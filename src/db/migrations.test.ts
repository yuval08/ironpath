import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrateRecord } from './migrations';
import { makePlan, makeResult, makeSession, makeSettings } from '@/test/factories';
import {
  SCHEMA_VERSION,
  setResultSchema,
  workoutPlanSchema,
  workoutSessionSchema,
  type WorkoutSession,
} from '@/types';
import { PROGRAMS } from '@/data/programs';

describe('schema v8 migration', () => {
  it('is registered and the app expects v8', () => {
    expect(SCHEMA_VERSION).toBe(8);
    expect(MIGRATIONS.at(-1)!.to).toBe(8);
  });

  it('carries v7 plans, sessions and settings forward without changing their content', () => {
    const session = makeSession({
      schemaVersion: 7,
      results: [makeResult('standard-push-up', [{ setNumber: 1, reps: 12 }])],
    });
    for (const row of [
      makePlan({ schemaVersion: 7 }),
      session,
      makeSettings({ schemaVersion: 7 }),
    ]) {
      const migrated = migrateRecord(row as { schemaVersion: number });
      expect(migrated).toEqual({ ...row, schemaVersion: 8 });
    }
  });

  it('parses a v7 session unchanged: every new set field is optional', () => {
    const v7 = makeSession({
      schemaVersion: 7,
      results: [makeResult('standard-push-up', [{ setNumber: 1, reps: 12 }])],
    });
    const parsed = workoutSessionSchema.parse(JSON.parse(JSON.stringify(v7)));
    const set = parsed.results[0]!.sets[0]!;
    expect(set.drops).toBeUndefined();
    expect(set.durationLeft).toBeUndefined();
    expect(set.intervalLog).toBeUndefined();
  });

  it('accepts drop segments, per-side durations, heart rate and an interval log on a set', () => {
    const set = setResultSchema.parse({
      setNumber: 3,
      reps: 10,
      weight: 100,
      completed: true,
      drops: [{ weight: 75, reps: 10, rir: 1, completed: true }],
      durationLeft: 40,
      durationRight: 38,
      avgHeartRate: 118,
      maxHeartRate: 141,
      workSpeed: 6.2,
      recoverSpeed: 4.5,
      intervalLog: [{ segment: 'warmUp', index: 0, startedAt: '2026-12-15T07:00:00.000Z' }],
    });
    expect(set.drops![0]).toEqual({ weight: 75, reps: 10, rir: 1, completed: true });
    expect(set.intervalLog![0]!.endedAt).toBeNull();
  });

  it('stores sessions and plans on the new full-body and cardio day slots', () => {
    const plan = workoutPlanSchema.parse(
      makePlan({
        programId: 'core-specialization-9wk',
        weeks: PROGRAMS['core-specialization-9wk'].buildWeeks(),
      }),
    );
    expect(plan.weeks[0]!.days.map((d) => d.dayType)).toEqual([
      'fullA',
      'cardioA',
      'fullB',
      'cardioB',
      'fullC',
    ]);
    const session: WorkoutSession = makeSession({ dayType: 'cardioA', weekday: 'tuesday' });
    expect(workoutSessionSchema.parse(session).dayType).toBe('cardioA');
  });
});

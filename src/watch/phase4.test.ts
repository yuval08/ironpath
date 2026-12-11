import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/db/db';
import { createSession, getSession, saveSession } from '@/db/repository';
import { makePlan, makeSettings } from '@/test/factories';
import type { WorkoutDay, WorkoutSession } from '@/types';
import {
  applySetFields,
  applyWatchMutation,
  createWatchSnapshot,
  createWatchSnapshotV2,
  executionStepsV2,
  setStateExt,
} from './sessionSync';
import {
  heartRateSchema,
  WATCH_PROTOCOLS,
  watchMutationV2Schema,
  watchResultV2Schema,
  watchSnapshotV2Schema,
} from './protocol';
import type { WatchMutationV2, WatchResultV2 } from './protocol';
import { parseWatchHeartRate, parseWatchHeartRateLog, withHeartRateSamples } from './transport';

const plan = makePlan();
const base = plan.weeks[0]!.days[0]!;
const deviceId = '00000000-0000-4000-8000-000000000003';
const PHONE = { versionName: '1.2.0', versionCode: 12 };
let session: WorkoutSession;
let epoch: string;
let day: WorkoutDay;

/** Day with one loaded reps exercise (ramp + drop), one timePerSide hold and one interval walk. */
function phase4Day(): WorkoutDay {
  const reps = base.prescriptions.find((p) => p.entryStyle === 'reps')!;
  return {
    ...base,
    prescriptions: [
      {
        ...reps,
        id: 'p-press',
        sets: 3,
        rampSets: 2,
        rampPlan: [
          { reps: 12, percent: 40 },
          { reps: 6, percent: 65, note: 'smooth' },
        ],
        rampRestSeconds: 60,
        restSeconds: 120,
        recommendedWeight: 100,
        weightIncrement: 5,
        dropSet: {
          setNumber: 3,
          drops: 1,
          reductionPercent: 25,
          repsLow: 8,
          repsHigh: 12,
          targetRir: 1,
          restBeforeDropSeconds: 0,
        },
      },
      {
        ...reps,
        id: 'p-plank',
        exerciseId: 'side-plank',
        entryStyle: 'timePerSide',
        sets: 1,
        durationSecondsLow: 30,
        durationSecondsHigh: 45,
        restSeconds: 60,
        rampSets: 0,
        rampPlan: undefined,
      },
      {
        ...reps,
        id: 'p-walk',
        exerciseId: 'japanese-interval-walk',
        entryStyle: 'intervals',
        sets: 1,
        restSeconds: 0,
        rampSets: 0,
        rampPlan: undefined,
        intervals: {
          warmUpSeconds: 300,
          cycles: 5,
          work: { seconds: 180, label: 'Fast', rpeLow: 7, rpeHigh: 8 },
          recover: { seconds: 180, label: 'Recovery', rpeLow: 3, rpeHigh: 4 },
          coolDownSeconds: 300,
        },
      },
    ],
  };
}

beforeEach(async () => {
  await Promise.all([db.sessions.clear(), db.plans.clear(), db.settings.clear(), db.meta.clear()]);
  day = phase4Day();
  const stored = { ...plan, weeks: [{ ...plan.weeks[0]!, days: [day] }] };
  await db.plans.put(stored);
  await db.settings.put(makeSettings({ weightUnit: 'lb' }));
  session = await createSession(stored, day);
  session = (await saveSession({ ...session, warmUpCompletedAt: new Date().toISOString() }))!;
  epoch = (await createWatchSnapshot(session.id)).epoch;
});

const result = (id: string) => session.results.find((r) => r.prescriptionId === id)!;
const stepsOf = (extended: boolean) =>
  executionStepsV2(day, session, 'lb', undefined, new Set(), extended);

function mutation(
  prescriptionId: string,
  setId: string,
  sequence: number,
  patch: Partial<WatchMutationV2>,
): WatchMutationV2 {
  const exercise = result(prescriptionId);
  return {
    protocolVersion: 2,
    opId: crypto.randomUUID(),
    epoch,
    sessionId: session.id,
    deviceId,
    sequence,
    baseRevision: 0,
    controlRevision: 1,
    op: 'complete',
    target: { prescriptionId, exerciseId: exercise.exerciseId, setId },
    expected: { completed: false },
    changes: { completed: true },
    undoOf: null,
    resolves: null,
    keep: null,
    createdAtWall: Date.now(),
    ...patch,
  };
}
const apply = (m: WatchMutationV2) => applyWatchMutation(m.opId, m) as Promise<WatchResultV2>;
const liveSet = async (prescriptionId: string, setId: string) =>
  (await getSession(session.id))!.results
    .find((r) => r.prescriptionId === prescriptionId)!
    .sets.find((s) => s.id === setId)!;

describe('protocol 3 negotiation', () => {
  it('advertises protocol 3 next to 1 and 2', () => {
    expect(WATCH_PROTOCOLS).toEqual([1, 2, 3]);
  });
  it('validates live heart-rate samples', () => {
    const sample = {
      sessionId: 's',
      setId: null,
      bpm: 112,
      avg: 104.5,
      max: 131,
      samples: 40,
      measuredAtWall: 1,
      sensor: 'ok',
    };
    expect(heartRateSchema.safeParse(sample).success).toBe(true);
    expect(heartRateSchema.safeParse({ ...sample, bpm: 400 }).success).toBe(false);
    expect(heartRateSchema.safeParse({ ...sample, extra: 1 }).success).toBe(false);
  });
  it('reads the streamed heart rate from the native report, with staleness and filters', () => {
    const sample = {
      sessionId: 's1',
      setId: 'w1',
      bpm: 120,
      avg: 110,
      max: 140,
      samples: 12,
      measuredAtWall: 1000,
      sensor: 'ok',
    };
    const report = { heartRate: { sample, receivedAtWall: 10_000 } };
    expect(parseWatchHeartRate(report, 's1', 'w1', 12_000)).toMatchObject({ bpm: 120, live: true });
    expect(parseWatchHeartRate(report, 's1', 'w1', 40_000)!.live).toBe(false);
    expect(parseWatchHeartRate(report, 'other', undefined, 12_000)).toBeNull();
    expect(parseWatchHeartRate({}, undefined, undefined, 12_000)).toBeNull();
    expect(
      parseWatchHeartRate({ heartRate: { sample: { bpm: 1 }, receivedAtWall: 1 } }),
    ).toBeNull();
  });
  it('reads the native bpm log for the session and stores it on the matching set', () => {
    const t0 = Date.parse('2026-12-16T07:00:00.000Z');
    const report = {
      heartRateLog: {
        sessionId: 's1',
        samples: [
          { t: t0 + 5000, bpm: 121.4, setId: 'w1' },
          { t: t0, bpm: 118, setId: 'w1' },
          { t: t0 + 9000, bpm: 0, setId: 'w1' },
          { t: t0 + 10_000, bpm: 125, setId: null },
        ],
      },
    };
    expect(parseWatchHeartRateLog(report, 'other')).toEqual([]);
    expect(parseWatchHeartRateLog({}, 's1')).toEqual([]);
    const log = parseWatchHeartRateLog(report, 's1');
    expect(log).toEqual([
      { setId: 'w1', time: '2026-12-16T07:00:00.000Z', bpm: 118 },
      { setId: 'w1', time: '2026-12-16T07:00:05.000Z', bpm: 121 },
      { setId: null, time: '2026-12-16T07:00:10.000Z', bpm: 125 },
    ]);
    const withSet = {
      ...session,
      results: session.results.map((r, i) =>
        i === 0 ? { ...r, sets: r.sets.map((s, j) => (j === 0 ? { ...s, id: 'w1' } : s)) } : r,
      ),
    };
    const next = withHeartRateSamples(withSet, log);
    expect(next.results[0]!.sets[0]!.heartRateSamples).toEqual([
      { time: '2026-12-16T07:00:00.000Z', bpm: 118 },
      { time: '2026-12-16T07:00:05.000Z', bpm: 121 },
    ]);
    expect(next.results[0]!.sets[1]?.heartRateSamples).toBeUndefined();
    expect(withHeartRateSamples(withSet, [])).toBe(withSet);
  });
});

describe('protocol 3 step extensions', () => {
  it('adds nothing for a v2-only watch apart from the ramp rest', () => {
    const steps = stepsOf(false);
    for (const step of steps) {
      expect(step).not.toHaveProperty('ramp');
      expect(step).not.toHaveProperty('drop');
      expect(step).not.toHaveProperty('timed');
      expect(step).not.toHaveProperty('intervals');
      expect(Object.keys(step.actual).sort()).toEqual(
        ['completed', 'reps', 'repsLeft', 'repsRight', 'weight', 'rpe', 'rir'].sort(),
      );
    }
    expect(steps.filter((s) => s.supported).map((s) => s.prescriptionId)).not.toContain('p-walk');
  });
  it('rests only after the last ramp set, using rampRestSeconds', () => {
    const press = stepsOf(true).filter((s) => s.prescriptionId === 'p-press');
    expect(press.map((s) => [s.isWarmUp, s.restAfter])).toEqual([
      [true, 0],
      [true, 60],
      [false, 120],
      [false, 120],
      [false, 120],
    ]);
  });
  it('describes ramp sets with reps, percent and a rounded suggested weight', () => {
    const ramps = stepsOf(true).filter((s) => s.isWarmUp);
    expect(ramps.map((s) => s.ramp)).toEqual([
      { reps: 12, percent: 40, note: null, weight: 40 },
      { reps: 6, percent: 65, note: 'smooth', weight: 65 },
    ]);
  });
  it('puts the drop prescription and drop fields on the scheduled working set only', () => {
    const working = stepsOf(true).filter((s) => s.prescriptionId === 'p-press' && !s.isWarmUp);
    expect(working.map((s) => s.drop != null)).toEqual([false, false, true]);
    expect(working[2]!.drop).toEqual({
      drops: 1,
      reductionPercent: 25,
      repsLow: 8,
      repsHigh: 12,
      targetRir: 1,
      weight: 75,
    });
    expect(working[2]!.actual).toMatchObject({
      dropWeight: null,
      dropReps: null,
      dropRir: null,
      dropCompleted: false,
    });
    expect(working[0]!.actual).not.toHaveProperty('dropCompleted');
  });
  it('supports timePerSide and interval walks on a protocol 3 watch', () => {
    const steps = stepsOf(true);
    const plank = steps.find((s) => s.prescriptionId === 'p-plank')!;
    expect(plank).toMatchObject({ supported: true, timed: { low: 30, high: 45 } });
    expect(plank.actual).toMatchObject({ durationLeft: null, durationRight: null });
    const walk = steps.find((s) => s.prescriptionId === 'p-walk')!;
    expect(walk.supported).toBe(true);
    expect(walk.intervals).toMatchObject({ warmUpSeconds: 300, cycles: 5 });
    expect(walk.actual).toMatchObject({
      durationSeconds: null,
      avgHeartRate: null,
      maxHeartRate: null,
    });
  });
  it('builds a schema-valid extended snapshot', async () => {
    const snapshot = await createWatchSnapshotV2(session.id, { phone: PHONE, extended: true });
    expect(watchSnapshotV2Schema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.steps.some((s) => s.drop)).toBe(true);
  });
  it('suggests ramp and drop weights from last session when today has none, like the phone', async () => {
    // Compiled programs carry no recommendedWeight: the base must come from history.
    const bare = {
      ...session,
      results: session.results.map((r) => ({
        ...r,
        recommendedWeight: null,
        sets: r.sets.map((s) => ({ ...s, weight: null })),
      })),
    };
    const press = bare.results.find((r) => r.prescriptionId === 'p-press')!;
    const previous = {
      ...press,
      sets: press.sets.map((s) => ({ ...s, weight: s.isWarmUp ? 20 : 100, completed: true })),
    };
    const steps = executionStepsV2(day, bare, 'lb', undefined, new Set(), true, (id) =>
      id === press.exerciseId ? previous : null,
    );
    const ramps = steps.filter((s) => s.prescriptionId === 'p-press' && s.isWarmUp);
    expect(ramps.map((s) => s.ramp?.weight)).toEqual([40, 65]);
    const drop = steps.find((s) => s.prescriptionId === 'p-press' && s.drop)!;
    expect(drop.drop!.weight).toBe(75);
    // Without history nothing is invented.
    const none = executionStepsV2(day, bare, 'lb', undefined, new Set(), true);
    expect(none.filter((s) => s.ramp).map((s) => s.ramp!.weight)).toEqual([null, null]);
  });
});

describe('protocol 3 mutations', () => {
  const dropSetId = () => result('p-press').sets.filter((s) => !s.isWarmUp)[2]!.id!;

  it('logs the working set, then its drop into SetResult.drops, then undoes the drop', async () => {
    const setId = dropSetId();
    const done = mutation('p-press', setId, 1, {
      expected: { completed: false, reps: null, weight: null },
      changes: { completed: true, reps: 10, weight: 100 },
    });
    expect((await apply(done)).state).toBe('committed');
    // The working set alone leaves this week's drop owed (blank, so no merge conflict
    // with the watch's later drop edit) and keeps the exercise open.
    expect((await liveSet('p-press', setId)).drops).toEqual([
      { weight: null, reps: null, rir: null, completed: false },
    ]);
    const drop = mutation('p-press', setId, 2, {
      op: 'edit',
      expected: { dropWeight: null, dropReps: null, dropCompleted: false },
      changes: { dropWeight: 75, dropReps: 9, dropCompleted: true },
    });
    expect(watchMutationV2Schema.safeParse(drop).success).toBe(true);
    const committed = await apply(drop);
    expect(watchResultV2Schema.safeParse(committed).success).toBe(true);
    expect(committed.state).toBe('committed');
    const set = await liveSet('p-press', setId);
    expect(set).toMatchObject({ completed: true, reps: 10, weight: 100 });
    expect(set.drops).toEqual([{ weight: 75, reps: 9, rir: null, completed: true }]);
    expect(set).not.toHaveProperty('avgHeartRate');
    const undo = mutation('p-press', setId, 3, {
      op: 'undo',
      undoOf: drop.opId,
      expected: drop.changes,
      changes: drop.expected,
    });
    expect((await apply(undo)).state).toBe('committed');
    // Undoing the drop puts it back to owed, as on the phone.
    expect((await liveSet('p-press', setId)).drops).toEqual([
      { weight: null, reps: null, rir: null, completed: false },
    ]);
  });
  it('reports a drop conflict with extension field names', async () => {
    const setId = dropSetId();
    const draft = (await getSession(session.id))!;
    draft.results
      .find((r) => r.prescriptionId === 'p-press')!
      .sets.find((s) => s.id === setId)!.drops = [{ weight: 70, reps: 8, rir: 1, completed: true }];
    await saveSession(draft);
    const drop = mutation('p-press', setId, 1, {
      op: 'edit',
      expected: { dropWeight: null, dropReps: null },
      changes: { dropWeight: 75, dropReps: 9 },
    });
    const outcome = await apply(drop);
    expect(outcome).toMatchObject({ state: 'conflict', code: 'fieldConflict', review: true });
    expect(outcome.fields.map((f) => f.field)).toEqual(['dropReps', 'dropWeight']);
    expect(watchResultV2Schema.safeParse(outcome).success).toBe(true);
    const snapshot = await createWatchSnapshotV2(session.id, { phone: PHONE, extended: true });
    expect(snapshot.reviews[0]!.fields.map((f) => f.field)).toEqual(['dropReps', 'dropWeight']);
    const legacy = await createWatchSnapshotV2(session.id, { phone: PHONE });
    expect(legacy.reviews[0]!.fields).toEqual([]);
  });
  it('stores left and right holds for timePerSide', async () => {
    const setId = result('p-plank').sets[0]!.id!;
    const done = mutation('p-plank', setId, 1, {
      expected: { completed: false, durationLeft: null, durationRight: null },
      changes: { completed: true, durationLeft: 35, durationRight: 32 },
    });
    expect((await apply(done)).state).toBe('committed');
    expect(await liveSet('p-plank', setId)).toMatchObject({
      completed: true,
      durationLeft: 35,
      durationRight: 32,
    });
  });
  it('stores the walk duration and watch heart rate on the walk set', async () => {
    const setId = result('p-walk').sets[0]!.id!;
    const done = mutation('p-walk', setId, 1, {
      expected: {
        completed: false,
        durationSeconds: null,
        avgHeartRate: null,
        maxHeartRate: null,
      },
      changes: { completed: true, durationSeconds: 2400, avgHeartRate: 118, maxHeartRate: 146 },
    });
    expect((await apply(done)).state).toBe('committed');
    const set = await liveSet('p-walk', setId);
    expect(set).toMatchObject({
      completed: true,
      durationSeconds: 2400,
      avgHeartRate: 118,
      maxHeartRate: 146,
    });
    expect(
      (await getSession(session.id))!.results.find((r) => r.prescriptionId === 'p-walk'),
    ).toMatchObject({ completed: true });
  });
  it('refuses out-of-range heart rates and unknown extension fields', () => {
    const setId = result('p-walk').sets[0]!.id!;
    const bad = mutation('p-walk', setId, 1, {
      expected: { completed: false, maxHeartRate: null },
      changes: { completed: true, maxHeartRate: 999 },
    });
    expect(watchMutationV2Schema.safeParse(bad).success).toBe(false);
    const unknown = mutation('p-walk', setId, 1, {
      expected: { completed: false, distance: null } as never,
      changes: { completed: true, distance: 3 } as never,
    });
    expect(watchMutationV2Schema.safeParse(unknown).success).toBe(false);
  });
});

describe('set field mapping', () => {
  const set = { setNumber: 1, reps: null, repsLeft: null, repsRight: null, weight: null } as never;
  it('round-trips drop fields through drops[0] and keeps later drops', () => {
    const withTwo = applySetFields(
      {
        ...(set as object),
        drops: [
          { weight: 1, reps: 1, rir: null, completed: true },
          { weight: 2, reps: 2, rir: null, completed: true },
        ],
      } as never,
      { dropWeight: 50 },
    );
    expect(withTwo.drops).toEqual([
      { weight: 50, reps: 1, rir: null, completed: true },
      { weight: 2, reps: 2, rir: null, completed: true },
    ]);
    expect(setStateExt(withTwo)).toMatchObject({
      dropWeight: 50,
      dropReps: 1,
      dropCompleted: true,
    });
  });
});

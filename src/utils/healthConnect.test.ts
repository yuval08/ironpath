import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/db';
import { addBodyComposition, listBodyComposition } from '@/db/bodyComposition';
import { makePlan, makeResult, makeSession, makeSettings } from '@/test/factories';
import { SCHEMA_VERSION } from '@/types';
import type { BodyComposition } from '@/types';
import {
  HEALTH_CONNECT_LEDGER_KEY,
  HealthConnect,
  bodyCompositionPayload,
  healthConnectStatus,
  healthConnectSupported,
  importBodyCompositionFromHealthConnect,
  readingsToBodyComposition,
  recordVersion,
  sessionPayload,
  syncToHealthConnect,
} from './healthConnect';

const native = vi.hoisted(() => ({ platform: 'android', available: true }));
const plugin = vi.hoisted(() => ({
  getStatus: vi.fn(),
  requestAccess: vi.fn(),
  openInstall: vi.fn(),
  openSettings: vi.fn(),
  writeSession: vi.fn(),
  writeBodyComposition: vi.fn(),
  readBodyComposition: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => plugin,
  Capacitor: {
    getPlatform: () => native.platform,
    isPluginAvailable: () => native.available,
    isNativePlatform: () => native.platform !== 'web',
  },
}));

const ALL = [
  'writeExercise',
  'writeHeartRate',
  'writeDistance',
  'writeWeight',
  'writeBodyFat',
  'writeLeanBodyMass',
  'writeBasalMetabolicRate',
  'readWeight',
  'readBodyFat',
];

function bodyRow(overrides: Partial<BodyComposition> = {}): BodyComposition {
  return {
    id: 'bodycomp_1',
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    schemaVersion: SCHEMA_VERSION,
    date: '2026-12-10',
    unit: 'lb',
    weight: 200.4,
    bodyFatPercent: 16.1,
    fatMass: 32.2,
    fatFreeMass: 168,
    muscleMass: 159.8,
    skeletalMusclePercent: 54.2,
    bmi: 22.7,
    visceralFat: 5,
    bmr: 2017,
    waistCm: 93,
    waistToHeight: 0.465,
    heightCm: 200,
    notes: '',
    source: 'baseline',
    healthConnectId: null,
    ...overrides,
  };
}

beforeEach(async () => {
  native.platform = 'android';
  native.available = true;
  vi.resetAllMocks();
  plugin.getStatus.mockResolvedValue({ status: 'available', granted: ALL });
  plugin.writeSession.mockResolvedValue({ written: 1, skipped: [] });
  plugin.writeBodyComposition.mockResolvedValue({ written: 4, skipped: [] });
  await Promise.all([
    db.plans.clear(),
    db.sessions.clear(),
    db.settings.clear(),
    db.meta.clear(),
    db.bodyComposition.clear(),
  ]);
  await db.settings.put(makeSettings({ weightUnit: 'lb', healthConnectSync: true }));
});

describe('availability', () => {
  it('no-ops in the browser PWA', async () => {
    native.platform = 'web';
    expect(healthConnectSupported()).toBe(false);
    expect(await healthConnectStatus()).toEqual({ status: 'unsupported', granted: [] });
    expect(await syncToHealthConnect()).toMatchObject({ outcome: 'unsupported' });
    expect(await importBodyCompositionFromHealthConnect()).toMatchObject({
      outcome: 'unsupported',
    });
    expect(plugin.getStatus).not.toHaveBeenCalled();
  });

  it('treats a failing native status call as unsupported', async () => {
    plugin.getStatus.mockRejectedValue(new Error('boom'));
    expect((await healthConnectStatus()).status).toBe('unsupported');
  });
});

describe('sessionPayload', () => {
  it('maps a gym session to strength training keyed by the session id', () => {
    const session = makeSession({
      id: 'session_gym',
      startedAt: '2026-12-14T17:00:00.000Z',
      completedAt: '2026-12-14T18:05:00.000Z',
      updatedAt: '2026-12-14T18:05:01.000Z',
      sessionNotes: ' Felt good ',
      results: [
        makeResult('back-squat', [{ weight: 100, reps: 8 }]),
        makeResult('backward-treadmill-walk', [
          { distanceMeters: 400, durationSeconds: 480 },
          { distanceMeters: 50, isWarmUp: true },
        ]),
      ],
    });
    const payload = sessionPayload(session, { title: 'Full body A' })!;
    expect(payload).toMatchObject({
      clientRecordId: 'ironpath-session-session_gym',
      version: Date.parse('2026-12-14T18:05:01.000Z'),
      startTime: '2026-12-14T17:00:00.000Z',
      endTime: '2026-12-14T18:05:00.000Z',
      exerciseType: 'strength',
      title: 'Full body A',
      notes: 'Felt good',
      segments: [],
      distance: { clientRecordId: 'ironpath-session-session_gym-distance', meters: 400 },
    });
    expect(payload.heartRate).toBeUndefined();
  });

  it('skips sessions that are not completed', () => {
    expect(sessionPayload(makeSession({ status: 'inProgress' }))).toBeNull();
    expect(sessionPayload(makeSession({ status: 'abandoned' }))).toBeNull();
  });

  it('falls back to elapsed time when there is no usable end time', () => {
    const payload = sessionPayload(
      makeSession({
        startedAt: '2026-12-14T17:00:00.000Z',
        completedAt: null,
        elapsedSeconds: 600,
      }),
    )!;
    expect(payload.endTime).toBe('2026-12-14T17:10:00.000Z');
  });

  it('turns an interval walk into walking segments, clamped and without overlaps', () => {
    const session = makeSession({
      id: 'session_walk',
      dayType: 'cardioA',
      startedAt: '2026-12-16T07:00:00.000Z',
      completedAt: '2026-12-16T07:40:00.000Z',
      results: [
        makeResult('japanese-interval-walk', [
          {
            distanceMeters: 3200,
            avgHeartRate: 121.6,
            maxHeartRate: 148,
            intervalLog: [
              // out of order on purpose; first starts before the session
              {
                segment: 'work',
                index: 1,
                startedAt: '2026-12-16T07:05:00.000Z',
                endedAt: '2026-12-16T07:08:00.000Z',
              },
              {
                segment: 'warmUp',
                index: 0,
                startedAt: '2026-12-16T06:59:00.000Z',
                endedAt: '2026-12-16T07:05:30.000Z',
              },
              {
                segment: 'recover',
                index: 1,
                startedAt: '2026-12-16T07:08:00.000Z',
                endedAt: null,
              },
              {
                segment: 'coolDown',
                index: 0,
                startedAt: '2026-12-16T07:11:00.000Z',
                endedAt: '2026-12-16T07:50:00.000Z',
              },
            ],
          },
        ]),
      ],
    });
    const payload = sessionPayload(session)!;
    expect(payload.exerciseType).toBe('walking');
    expect(payload.title).toBe('Interval walk');
    expect(payload.segments).toEqual([
      {
        startTime: '2026-12-16T07:00:00.000Z',
        endTime: '2026-12-16T07:05:30.000Z',
        type: 'walking',
      },
      {
        startTime: '2026-12-16T07:05:30.000Z',
        endTime: '2026-12-16T07:08:00.000Z',
        type: 'walking',
      },
      {
        startTime: '2026-12-16T07:08:00.000Z',
        endTime: '2026-12-16T07:11:00.000Z',
        type: 'walking',
      },
      {
        startTime: '2026-12-16T07:11:00.000Z',
        endTime: '2026-12-16T07:40:00.000Z',
        type: 'walking',
      },
    ]);
    expect(payload.distance?.meters).toBe(3200);
    expect(payload.notes).toBe('Avg HR 122 bpm, max HR 148 bpm');
    expect(payload.heartRate).toBeUndefined();
  });

  it('includes heart-rate samples inside the session window when supplied', () => {
    const payload = sessionPayload(
      makeSession({
        id: 's',
        startedAt: '2026-12-16T07:00:00.000Z',
        completedAt: '2026-12-16T07:40:00.000Z',
      }),
      {
        heartRateSamples: [
          { time: '2026-12-16T07:01:00.000Z', bpm: 110 },
          { time: '2026-12-16T08:01:00.000Z', bpm: 110 },
          { time: '2026-12-16T07:02:00.000Z', bpm: 0 },
        ],
      },
    )!;
    expect(payload.heartRate).toEqual({
      clientRecordId: 'ironpath-session-s-heart-rate',
      samples: [{ time: '2026-12-16T07:01:00.000Z', bpm: 110 }],
    });
  });

  it('writes the watch readings stored on the walk sets as heart-rate samples', () => {
    const payload = sessionPayload(
      makeSession({
        id: 's',
        startedAt: '2026-12-16T07:00:00.000Z',
        completedAt: '2026-12-16T07:40:00.000Z',
        results: [
          makeResult('japanese-interval-walk', [
            {
              completed: true,
              heartRateSamples: [
                { time: '2026-12-16T07:02:00.000Z', bpm: 121 },
                { time: '2026-12-16T07:01:00.000Z', bpm: 110 },
                { time: '2026-12-16T09:00:00.000Z', bpm: 99 },
              ],
            },
          ]),
        ],
      }),
    )!;
    expect(payload.heartRate?.samples).toEqual([
      { time: '2026-12-16T07:01:00.000Z', bpm: 110 },
      { time: '2026-12-16T07:02:00.000Z', bpm: 121 },
    ]);
  });

  it('versions by updatedAt and never returns a non-positive version', () => {
    expect(recordVersion('2026-12-14T18:05:01.000Z')).toBe(Date.parse('2026-12-14T18:05:01.000Z'));
    expect(recordVersion('garbage')).toBe(1);
  });
});

describe('bodyCompositionPayload', () => {
  it('writes weight, body fat, lean mass and BMR in kg', () => {
    const payload = bodyCompositionPayload(bodyRow())!;
    expect(payload.time).toBe(new Date(2026, 11, 10, 8).toISOString());
    expect(payload.records).toEqual([
      { kind: 'weight', clientRecordId: 'ironpath-bodycomp-bodycomp_1-weight', value: 90.9 },
      { kind: 'bodyFat', clientRecordId: 'ironpath-bodycomp-bodycomp_1-body-fat', value: 16.1 },
      {
        kind: 'leanBodyMass',
        clientRecordId: 'ironpath-bodycomp-bodycomp_1-lean-mass',
        value: 76.2,
      },
      { kind: 'bmr', clientRecordId: 'ironpath-bodycomp-bodycomp_1-bmr', value: 2017 },
    ]);
  });

  it('never writes back rows that came from Health Connect, or rows with nothing to write', () => {
    expect(bodyCompositionPayload(bodyRow({ source: 'healthConnect' }))).toBeNull();
    expect(
      bodyCompositionPayload(
        bodyRow({ weight: null, bodyFatPercent: null, fatFreeMass: null, bmr: null }),
      ),
    ).toBeNull();
  });
});

describe('syncToHealthConnect', () => {
  it('does nothing while the setting is off', async () => {
    await db.settings.put(makeSettings({ healthConnectSync: false }));
    expect(await syncToHealthConnect()).toMatchObject({ outcome: 'disabled' });
    expect(plugin.writeSession).not.toHaveBeenCalled();
  });

  it('needs at least one write permission', async () => {
    plugin.getStatus.mockResolvedValue({ status: 'available', granted: ['readWeight'] });
    expect(await syncToHealthConnect()).toMatchObject({ outcome: 'noPermission' });
  });

  it('writes completed sessions once, re-sends edits, and force re-sends everything', async () => {
    await db.sessions.bulkPut([
      makeSession({ id: 'done', date: '2026-08-04', updatedAt: '2026-08-04T10:00:00.000Z' }),
      makeSession({ id: 'old', date: '2026-01-01' }),
      makeSession({ id: 'open', date: '2026-08-05', status: 'inProgress' }),
    ]);
    await db.plans.put(makePlan({ startDate: '2026-08-03' }));
    await addBodyComposition({ date: '2026-08-04', unit: 'lb', weight: 200 });

    const first = await syncToHealthConnect();
    expect(first).toMatchObject({ outcome: 'synced', sessions: 1, bodyComposition: 1, failed: 0 });
    expect(plugin.writeSession).toHaveBeenCalledTimes(1);
    expect(plugin.writeSession.mock.calls[0]![0].session.clientRecordId).toBe(
      'ironpath-session-done',
    );

    // Unchanged → nothing re-sent.
    plugin.writeSession.mockClear();
    plugin.writeBodyComposition.mockClear();
    expect(await syncToHealthConnect()).toMatchObject({ sessions: 0, bodyComposition: 0 });
    expect(plugin.writeSession).not.toHaveBeenCalled();

    // Edited after completion → re-sent with a higher version.
    await db.sessions.update('done', { updatedAt: '2026-08-05T10:00:00.000Z' });
    await syncToHealthConnect();
    expect(plugin.writeSession).toHaveBeenCalledTimes(1);
    expect(plugin.writeSession.mock.calls[0]![0].session.version).toBe(
      Date.parse('2026-08-05T10:00:00.000Z'),
    );

    // Sync now.
    plugin.writeSession.mockClear();
    plugin.writeBodyComposition.mockClear();
    expect(await syncToHealthConnect({ force: true })).toMatchObject({
      sessions: 1,
      bodyComposition: 1,
    });
  });

  it('retries rows that were skipped for a missing permission or failed', async () => {
    await db.sessions.put(makeSession({ id: 'done', date: '2026-08-04' }));
    plugin.writeSession.mockResolvedValueOnce({ written: 0, skipped: ['writeExercise'] });
    expect(await syncToHealthConnect()).toMatchObject({ missing: ['writeExercise'] });
    plugin.writeSession.mockRejectedValueOnce(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await syncToHealthConnect()).toMatchObject({ failed: 1 });
    expect(await syncToHealthConnect()).toMatchObject({ sessions: 1, failed: 0 });
    const ledger = (await db.meta.get(HEALTH_CONNECT_LEDGER_KEY))?.value as {
      sessions: Record<string, number>;
    };
    expect(ledger.sessions.done).toBeGreaterThan(0);
  });

  it('shares one in-flight automatic sync', async () => {
    await db.sessions.put(makeSession({ id: 'done', date: '2026-08-04' }));
    const [a, b] = await Promise.all([syncToHealthConnect(), syncToHealthConnect()]);
    expect(a).toBe(b);
    expect(HealthConnect.writeSession).toHaveBeenCalledTimes(1);
  });
});

describe('import weight & body fat', () => {
  const reading = <T extends object>(date: string, time: string, extra: T) => ({
    id: `${date}-${time}`,
    time,
    localDate: date,
    origin: 'com.sec.android.app.shealth',
    clientRecordId: null as string | null,
    ...extra,
  });

  it('keeps the latest reading per day, converts units and ignores Ironpath writes', () => {
    const rows = readingsToBodyComposition(
      {
        weights: [
          reading('2026-12-15', '2026-12-15T06:00:00Z', { kg: 91 }),
          reading('2026-12-15', '2026-12-15T07:00:00Z', { kg: 90 }),
          {
            ...reading('2026-12-16', '2026-12-16T07:00:00Z', { kg: 80 }),
            clientRecordId: 'ironpath-bodycomp-x-weight',
          },
        ],
        bodyFat: [reading('2026-12-16', '2026-12-16T07:00:00Z', { percent: 15.94 })],
      },
      'lb',
    );
    expect(rows).toEqual([
      {
        date: '2026-12-15',
        unit: 'lb',
        source: 'healthConnect',
        healthConnectId: 'hc-2026-12-15',
        weight: 198.4,
      },
      {
        date: '2026-12-16',
        unit: 'lb',
        source: 'healthConnect',
        healthConnectId: 'hc-2026-12-16',
        bodyFatPercent: 15.9,
      },
    ]);
  });

  it('stores one healthConnect row per day and re-imports without duplicating', async () => {
    plugin.readBodyComposition.mockResolvedValue({
      weights: [reading('2026-12-15', '2026-12-15T07:00:00Z', { kg: 90 })],
      bodyFat: [reading('2026-12-15', '2026-12-15T07:00:00Z', { percent: 16 })],
    });
    const now = new Date('2026-12-16T00:00:00Z');
    expect(await importBodyCompositionFromHealthConnect({ now })).toEqual({
      outcome: 'imported',
      imported: 1,
    });
    expect(plugin.readBodyComposition).toHaveBeenCalledWith({
      since: new Date(now.getTime() - 90 * 86_400_000).toISOString(),
    });
    await importBodyCompositionFromHealthConnect({ now });
    const rows = (await listBodyComposition()).filter((r) => r.source === 'healthConnect');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ date: '2026-12-15', weight: 198.4, bodyFatPercent: 16 });
  });

  it('needs read access', async () => {
    plugin.getStatus.mockResolvedValue({ status: 'available', granted: ['writeExercise'] });
    expect(await importBodyCompositionFromHealthConnect()).toEqual({
      outcome: 'noPermission',
      imported: 0,
    });
  });
});

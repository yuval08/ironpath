import { Capacitor, registerPlugin } from '@capacitor/core';
import { db } from '@/db/db';
import { migrateAll } from '@/db/migrations';
import { getPlan, getSettings } from '@/db/repository';
import {
  LB_PER_KG,
  convertMass,
  listBodyComposition,
  upsertBodyCompositionBySource,
} from '@/db/bodyComposition';
import type { BodyCompositionInput } from '@/db/bodyComposition';
import type { BodyComposition, WeightUnit, WorkoutPlan, WorkoutSession } from '@/types';

/**
 * Health Connect (phase 8, phone APK only). The native HealthConnectPlugin maps the
 * payloads built here onto Health Connect records; everything that decides WHAT to
 * write lives in this file so it can be tested without a device. In the browser PWA
 * every entry point is a no-op.
 *
 * Idempotency: every record carries clientRecordId = `ironpath-…-{row id}` and
 * clientRecordVersion = the row's updatedAt in ms, so writing a row again updates the
 * record Health Connect already has instead of adding a second one.
 */

/** Short permission names shared with HealthConnectPlugin.kt. */
export const HEALTH_CONNECT_PERMISSIONS = [
  'writeExercise',
  'writeHeartRate',
  'writeDistance',
  'writeWeight',
  'writeBodyFat',
  'writeLeanBodyMass',
  'writeBasalMetabolicRate',
  'readWeight',
  'readBodyFat',
] as const;
export type HealthConnectPermission = (typeof HEALTH_CONNECT_PERMISSIONS)[number];

export type HealthConnectAvailability =
  'available' | 'notInstalled' | 'updateRequired' | 'unsupported';

export interface HealthConnectStatus {
  status: HealthConnectAvailability;
  granted: HealthConnectPermission[];
}

export interface HealthConnectSegment {
  startTime: string;
  endTime: string;
  type: 'walking' | 'rest';
}

export interface HealthConnectSessionPayload {
  clientRecordId: string;
  version: number;
  startTime: string;
  endTime: string;
  exerciseType: 'strength' | 'walking';
  title: string;
  notes: string;
  segments: HealthConnectSegment[];
  distance?: { clientRecordId: string; meters: number };
  heartRate?: { clientRecordId: string; samples: { time: string; bpm: number }[] };
}

export type BodyRecordKind = 'weight' | 'bodyFat' | 'leanBodyMass' | 'bmr';

export interface HealthConnectBodyPayload {
  version: number;
  time: string;
  records: { kind: BodyRecordKind; clientRecordId: string; value: number }[];
}

export interface HealthConnectReading {
  id: string;
  time: string;
  /** yyyy-MM-dd in the zone the reading was taken. */
  localDate: string;
  origin: string;
  clientRecordId: string | null;
}

export interface HealthConnectReadings {
  weights: (HealthConnectReading & { kg: number })[];
  bodyFat: (HealthConnectReading & { percent: number })[];
}

interface WriteResult {
  written: number;
  skipped: HealthConnectPermission[];
}

interface HealthConnectPluginApi {
  getStatus(): Promise<HealthConnectStatus>;
  requestAccess(): Promise<HealthConnectStatus>;
  openInstall(): Promise<void>;
  openSettings(): Promise<void>;
  writeSession(options: { session: HealthConnectSessionPayload }): Promise<WriteResult>;
  writeBodyComposition(options: { entry: HealthConnectBodyPayload }): Promise<WriteResult>;
  readBodyComposition(options: { since: string }): Promise<HealthConnectReadings>;
}

export const HealthConnect = registerPlugin<HealthConnectPluginApi>('HealthConnect');

/** The phone APK with the native plugin; false in the browser and on older APKs. */
export function healthConnectSupported(): boolean {
  return Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('HealthConnect');
}

const UNSUPPORTED: HealthConnectStatus = { status: 'unsupported', granted: [] };

export async function healthConnectStatus(): Promise<HealthConnectStatus> {
  if (!healthConnectSupported()) return UNSUPPORTED;
  try {
    return await HealthConnect.getStatus();
  } catch {
    return UNSUPPORTED;
  }
}

/** Health Connect's own permission screen; resolves to the status after the user returns. */
export async function requestHealthConnectAccess(): Promise<HealthConnectStatus> {
  if (!healthConnectSupported()) return UNSUPPORTED;
  return HealthConnect.requestAccess();
}

export async function openHealthConnectInstall(): Promise<void> {
  if (healthConnectSupported()) await HealthConnect.openInstall();
}

export async function openHealthConnectSettings(): Promise<void> {
  if (healthConnectSupported()) await HealthConnect.openSettings();
}

/** Privacy text shown in Settings; same wording as res/values/health_connect.xml. */
export const HEALTH_CONNECT_PRIVACY: readonly string[] = [
  'Ironpath is a personal training log. Everything it records stays on this phone.',
  'What Ironpath writes to Health Connect, only after you turn on "Sync to Health Connect": each completed gym session as a strength-training exercise session; each interval walk as a walking session with one segment per warm-up, work, recovery and cool-down interval, plus the walk distance; heart rate recorded by the Ironpath watch app, when available; the body-composition entries you log: weight, body fat, lean body mass and basal metabolic rate.',
  'What Ironpath reads from Health Connect, only when you tap "Import weight & body fat": weight and body-fat readings, to fill in body-composition entries.',
  "Ironpath has no servers, accounts, analytics or advertising. It never sends health data off this device and never shares it with anyone. Data written to Health Connect is managed by Health Connect; you can review or delete it, or withdraw Ironpath's access at any time, in the Health Connect app.",
];

/* ------------------------------------------------------------------ */
/* Payload builders (pure)                                             */
/* ------------------------------------------------------------------ */

export const CLIENT_RECORD_PREFIX = 'ironpath-';
const WALK_EXERCISE_ID = 'japanese-interval-walk';

/** clientRecordVersion: the row's updatedAt in ms, so every edit outranks the last write. */
export function recordVersion(updatedAt: string): number {
  const ms = Date.parse(updatedAt);
  return Number.isFinite(ms) && ms > 0 ? ms : 1;
}

export function isWalkSession(session: WorkoutSession): boolean {
  return (
    session.dayType === 'cardioA' ||
    session.dayType === 'cardioB' ||
    session.results.some(
      (r) =>
        (r.substitutionExerciseId ?? r.exerciseId) === WALK_EXERCISE_ID ||
        r.sets.some((s) => (s.intervalLog?.length ?? 0) > 0),
    )
  );
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The Health Connect shape of a completed session, or null when it is not completed.
 * Walks become walking sessions with one segment per logged interval (clamped into the
 * session window, overlaps trimmed); everything else is strength training.
 */
export function sessionPayload(
  session: WorkoutSession,
  options: { title?: string; heartRateSamples?: { time: string; bpm: number }[] } = {},
): HealthConnectSessionPayload | null {
  if (session.status !== 'completed') return null;
  const startMs = Date.parse(session.startedAt);
  if (!Number.isFinite(startMs)) return null;
  const completedMs = session.completedAt ? Date.parse(session.completedAt) : NaN;
  let endMs = Number.isFinite(completedMs)
    ? completedMs
    : startMs + Math.max(0, session.elapsedSeconds) * 1000;
  if (endMs <= startMs) endMs = startMs + Math.max(60, session.elapsedSeconds) * 1000;

  const walking = isWalkSession(session);
  const sets = session.results.flatMap((r) => r.sets);
  const segments: HealthConnectSegment[] = [];
  if (walking) {
    const log = sets
      .flatMap((s) => s.intervalLog ?? [])
      .map((e) => ({
        start: Date.parse(e.startedAt),
        end: e.endedAt ? Date.parse(e.endedAt) : NaN,
      }))
      .filter((e) => Number.isFinite(e.start))
      .sort((a, b) => a.start - b.start);
    let cursor = startMs;
    log.forEach((entry, i) => {
      const next = log[i + 1]?.start;
      const rawEnd = Number.isFinite(entry.end) ? entry.end : (next ?? endMs);
      const start = Math.max(entry.start, cursor, startMs);
      const end = Math.min(rawEnd, endMs);
      if (end <= start) return;
      segments.push({ startTime: iso(start), endTime: iso(end), type: 'walking' });
      cursor = end;
    });
  }

  const meters = sets
    .filter((s) => s.completed && !s.isWarmUp && (s.distanceMeters ?? 0) > 0)
    .reduce((sum, s) => sum + (s.distanceMeters ?? 0), 0);

  const avg = sets.map((s) => s.avgHeartRate).filter((v): v is number => v != null && v > 0);
  const max = sets.map((s) => s.maxHeartRate).filter((v): v is number => v != null && v > 0);
  const heartSummary = [
    avg.length ? `Avg HR ${Math.round(avg.reduce((a, b) => a + b, 0) / avg.length)} bpm` : '',
    max.length ? `max HR ${Math.max(...max)} bpm` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const id = `${CLIENT_RECORD_PREFIX}session-${session.id}`;
  // The watch readings stored on the walk sets, unless the caller supplies its own.
  const samples = (options.heartRateSamples ?? sets.flatMap((s) => s.heartRateSamples ?? []))
    .filter((s) => {
      const t = Date.parse(s.time);
      return s.bpm >= 1 && s.bpm <= 300 && t >= startMs && t <= endMs;
    })
    .sort((a, b) => a.time.localeCompare(b.time))
    .map((s) => ({ time: s.time, bpm: Math.round(s.bpm) }));
  return {
    clientRecordId: id,
    version: recordVersion(session.updatedAt),
    startTime: iso(startMs),
    endTime: iso(endMs),
    exerciseType: walking ? 'walking' : 'strength',
    title: options.title ?? (walking ? 'Interval walk' : 'Strength training'),
    notes: [session.sessionNotes.trim(), heartSummary].filter(Boolean).join('\n'),
    segments,
    ...(meters > 0 ? { distance: { clientRecordId: `${id}-distance`, meters } } : {}),
    ...(samples.length ? { heartRate: { clientRecordId: `${id}-heart-rate`, samples } } : {}),
  };
}

const toKg = (value: number, unit: WeightUnit) =>
  Math.round((unit === 'kg' ? value : value / LB_PER_KG) * 100) / 100;

/** A body-composition entry as Health Connect records; null for rows that came from Health Connect. */
export function bodyCompositionPayload(entry: BodyComposition): HealthConnectBodyPayload | null {
  if (entry.source === 'healthConnect') return null;
  const [y, m, d] = entry.date.split('-').map(Number);
  if (!y || !m || !d) return null;
  // Measurement days have no time of day; morning local time is the conventional weigh-in.
  const time = new Date(y, m - 1, d, 8, 0, 0).toISOString();
  const id = `${CLIENT_RECORD_PREFIX}bodycomp-${entry.id}`;
  const records: HealthConnectBodyPayload['records'] = [];
  if (entry.weight != null && entry.weight > 0)
    records.push({
      kind: 'weight',
      clientRecordId: `${id}-weight`,
      value: toKg(entry.weight, entry.unit),
    });
  if (entry.bodyFatPercent != null && entry.bodyFatPercent > 0 && entry.bodyFatPercent <= 100)
    records.push({
      kind: 'bodyFat',
      clientRecordId: `${id}-body-fat`,
      value: entry.bodyFatPercent,
    });
  if (entry.fatFreeMass != null && entry.fatFreeMass > 0)
    records.push({
      kind: 'leanBodyMass',
      clientRecordId: `${id}-lean-mass`,
      value: toKg(entry.fatFreeMass, entry.unit),
    });
  if (entry.bmr != null && entry.bmr > 0)
    records.push({ kind: 'bmr', clientRecordId: `${id}-bmr`, value: entry.bmr });
  if (records.length === 0) return null;
  return { version: recordVersion(entry.updatedAt), time, records };
}

/** Health Connect id of the one imported row per day (dedupe by date + source). */
export const importedRowId = (date: string) => `hc-${date}`;

/**
 * Health Connect readings → one body-composition input per day (the latest reading of
 * each kind that day), masses in `unit`. Ironpath's own writes are ignored so an
 * import never echoes back what a sync wrote.
 */
export function readingsToBodyComposition(
  readings: HealthConnectReadings,
  unit: WeightUnit,
): (BodyCompositionInput & { healthConnectId: string })[] {
  const foreign = <T extends HealthConnectReading>(rows: T[]) =>
    rows.filter((r) => !(r.clientRecordId ?? '').startsWith(CLIENT_RECORD_PREFIX));
  const latest = <T extends HealthConnectReading>(rows: T[]) => {
    const byDay = new Map<string, T>();
    for (const row of foreign(rows)) {
      const current = byDay.get(row.localDate);
      if (!current || Date.parse(row.time) > Date.parse(current.time))
        byDay.set(row.localDate, row);
    }
    return byDay;
  };
  const weights = latest(readings.weights);
  const fat = latest(readings.bodyFat);
  const days = [...new Set([...weights.keys(), ...fat.keys()])].sort();
  return days.map((date) => {
    const weight = weights.get(date);
    const bodyFat = fat.get(date);
    return {
      date,
      unit,
      source: 'healthConnect' as const,
      healthConnectId: importedRowId(date),
      ...(weight ? { weight: convertMass(weight.kg, 'kg', unit) } : {}),
      ...(bodyFat ? { bodyFatPercent: Math.round(bodyFat.percent * 10) / 10 } : {}),
    };
  });
}

/* ------------------------------------------------------------------ */
/* Sync                                                                */
/* ------------------------------------------------------------------ */

/** Last version written per row id; lets the automatic sync skip unchanged rows. */
export const HEALTH_CONNECT_LEDGER_KEY = 'healthConnectSyncLedger';

interface Ledger {
  sessions: Record<string, number>;
  bodyComposition: Record<string, number>;
}

async function readLedger(): Promise<Ledger> {
  const value = (await db.meta.get(HEALTH_CONNECT_LEDGER_KEY))?.value as
    Partial<Ledger> | undefined;
  return { sessions: { ...value?.sessions }, bodyComposition: { ...value?.bodyComposition } };
}

export interface HealthConnectSyncResult {
  outcome: 'synced' | 'disabled' | 'unsupported' | 'unavailable' | 'noPermission';
  sessions: number;
  bodyComposition: number;
  failed: number;
  /** Permissions a record needed but did not have. */
  missing: HealthConnectPermission[];
}

const WRITE_PERMISSIONS: HealthConnectPermission[] = [
  'writeExercise',
  'writeHeartRate',
  'writeDistance',
  'writeWeight',
  'writeBodyFat',
  'writeLeanBodyMass',
  'writeBasalMetabolicRate',
];

function dayTitle(plans: Map<string, WorkoutPlan>, session: WorkoutSession): string | undefined {
  const plan = plans.get(session.planId);
  for (const week of plan?.weeks ?? []) {
    const day = week.days.find((d) => d.id === session.dayId);
    if (day) return day.title;
  }
  return undefined;
}

let running: Promise<HealthConnectSyncResult> | null = null;

/**
 * Writes completed sessions (on or after the active plan's start date) and body-composition
 * entries to Health Connect. Without `force` only rows changed since their last write are
 * sent; `force` (Settings → Sync now) re-sends everything, which Health Connect dedupes by
 * clientRecordId. Never throws for an individual row: failures are counted and logged.
 */
export async function syncToHealthConnect(
  options: { force?: boolean } = {},
): Promise<HealthConnectSyncResult> {
  if (running) {
    if (!options.force) return running;
    await running.catch(() => undefined);
  }
  running = runSync(options.force ?? false).finally(() => {
    running = null;
  });
  return running;
}

async function runSync(force: boolean): Promise<HealthConnectSyncResult> {
  const result: HealthConnectSyncResult = {
    outcome: 'synced',
    sessions: 0,
    bodyComposition: 0,
    failed: 0,
    missing: [],
  };
  if (!healthConnectSupported()) return { ...result, outcome: 'unsupported' };
  const settings = await getSettings();
  if (!settings?.healthConnectSync) return { ...result, outcome: 'disabled' };
  const status = await healthConnectStatus();
  if (status.status !== 'available') return { ...result, outcome: 'unavailable' };
  if (!WRITE_PERMISSIONS.some((p) => status.granted.includes(p)))
    return { ...result, outcome: 'noPermission' };

  const ledger = await readLedger();
  const missing = new Set<HealthConnectPermission>();
  const activePlan = await getPlan();
  const since = activePlan?.startDate ?? '';
  const plans = new Map(migrateAll(await db.plans.toArray()).map((p) => [p.id, p]));
  const sessions = migrateAll(await db.sessions.toArray()).filter(
    (s) => s.status === 'completed' && s.date >= since,
  );

  for (const session of sessions) {
    const payload = sessionPayload(session, { title: dayTitle(plans, session) });
    if (!payload) continue;
    if (!force && (ledger.sessions[session.id] ?? 0) >= payload.version) continue;
    try {
      const written = await HealthConnect.writeSession({ session: payload });
      written.skipped.forEach((p) => missing.add(p));
      // A record skipped for a missing permission is retried once access is granted.
      if (written.skipped.length === 0) ledger.sessions[session.id] = payload.version;
      if (written.written > 0) result.sessions += 1;
    } catch (error) {
      result.failed += 1;
      console.error('[health-connect] session write failed', session.id, error);
    }
  }

  for (const entry of await listBodyComposition()) {
    const payload = bodyCompositionPayload(entry);
    if (!payload) continue;
    if (!force && (ledger.bodyComposition[entry.id] ?? 0) >= payload.version) continue;
    try {
      const written = await HealthConnect.writeBodyComposition({ entry: payload });
      written.skipped.forEach((p) => missing.add(p));
      if (written.skipped.length === 0) ledger.bodyComposition[entry.id] = payload.version;
      if (written.written > 0) result.bodyComposition += 1;
    } catch (error) {
      result.failed += 1;
      console.error('[health-connect] body composition write failed', entry.id, error);
    }
  }

  await db.meta.put({ key: HEALTH_CONNECT_LEDGER_KEY, value: ledger });
  return { ...result, missing: [...missing] };
}

export interface HealthConnectImportResult {
  outcome: 'imported' | 'unsupported' | 'unavailable' | 'noPermission';
  /** Days added or refreshed. */
  imported: number;
}

/**
 * Reads weight and body fat from Health Connect (e.g. a Galaxy Watch BIA reading synced by
 * Samsung Health) and stores one `healthConnect` body-composition row per day. Re-importing
 * refreshes that day's row instead of adding another.
 */
export async function importBodyCompositionFromHealthConnect(
  options: { sinceDays?: number; now?: Date } = {},
): Promise<HealthConnectImportResult> {
  if (!healthConnectSupported()) return { outcome: 'unsupported', imported: 0 };
  const status = await healthConnectStatus();
  if (status.status !== 'available') return { outcome: 'unavailable', imported: 0 };
  if (!status.granted.includes('readWeight') && !status.granted.includes('readBodyFat'))
    return { outcome: 'noPermission', imported: 0 };
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - (options.sinceDays ?? 90) * 86_400_000).toISOString();
  const readings = await HealthConnect.readBodyComposition({ since });
  const unit = (await getSettings())?.weightUnit ?? 'lb';
  const rows = readingsToBodyComposition(readings, unit);
  for (const row of rows) await upsertBodyCompositionBySource(row, 'healthConnect');
  return { outcome: 'imported', imported: rows.length };
}

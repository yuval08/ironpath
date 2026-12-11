import { format, parseISO, startOfWeek } from 'date-fns';
import { db, newId, nowIso } from './db';
import { migrateAll } from './migrations';
import { SCHEMA_VERSION, bodyCompositionSchema } from '@/types';
import type { BodyComposition, BodyCompositionSource, WeightUnit } from '@/types';

/**
 * Body-composition measurements (schema v8). Each row records its own `unit`, so
 * nothing here depends on the current settings unit staying the same; readers
 * convert with {@link inUnit}.
 */

export const LB_PER_KG = 2.2046226218;

/** Set once the 10 Dec 2026 baseline has been written, so deleting it is permanent. */
export const BODY_COMPOSITION_BASELINE_META_KEY = 'bodyCompositionBaselineSeeded';
export const BODY_COMPOSITION_BASELINE_ID = 'bodycomp_baseline_2026-12-10';

/** The metrics a measurement can carry; everything except bookkeeping. */
export type BodyCompositionInput = Pick<BodyComposition, 'date' | 'unit'> &
  Partial<
    Pick<
      BodyComposition,
      | 'weight'
      | 'bodyFatPercent'
      | 'fatMass'
      | 'fatFreeMass'
      | 'muscleMass'
      | 'skeletalMusclePercent'
      | 'bmi'
      | 'visceralFat'
      | 'bmr'
      | 'waistCm'
      | 'waistToHeight'
      | 'heightCm'
      | 'notes'
      | 'source'
      | 'healthConnectId'
    >
  >;

/** Mass fields stored in the row's `unit`. */
export const MASS_FIELDS = ['weight', 'fatMass', 'fatFreeMass', 'muscleMass'] as const;

/** Fields averaged per week (everything numeric). */
export const AVERAGED_FIELDS = [
  'weight',
  'bodyFatPercent',
  'fatMass',
  'fatFreeMass',
  'muscleMass',
  'skeletalMusclePercent',
  'bmi',
  'visceralFat',
  'bmr',
  'waistCm',
  'waistToHeight',
] as const;
export type AveragedField = (typeof AVERAGED_FIELDS)[number];

/** Assessment of 10 Dec 2026 (Phase 4 brief §13), as measured: masses in lb. Age 43. */
export const BASELINE_BODY_COMPOSITION: BodyCompositionInput = {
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
  notes: 'Phase 4 baseline assessment (age 43). Waist measured at the belly button.',
  source: 'baseline',
};

const round1 = (value: number) => Math.round(value * 10) / 10;

export function convertMass(value: number, from: WeightUnit, to: WeightUnit): number {
  if (from === to) return value;
  return round1(from === 'lb' ? value / LB_PER_KG : value * LB_PER_KG);
}

/** The same measurement with its mass fields expressed in `unit`. */
export function inUnit<T extends BodyCompositionInput>(entry: T, unit: WeightUnit): T {
  if (entry.unit === unit) return entry;
  const next = { ...entry, unit };
  for (const field of MASS_FIELDS) {
    const value = entry[field];
    if (value != null) next[field] = convertMass(value, entry.unit, unit);
  }
  return next;
}

function toRow(id: string, input: BodyCompositionInput): BodyComposition {
  const ts = nowIso();
  return bodyCompositionSchema.parse({
    ...input,
    id,
    createdAt: ts,
    updatedAt: ts,
    schemaVersion: SCHEMA_VERSION,
  });
}

/** All measurements, oldest first. */
export async function listBodyComposition(): Promise<BodyComposition[]> {
  return migrateAll(await db.bodyComposition.toArray()).sort(
    (a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt),
  );
}

export async function getBodyComposition(id: string): Promise<BodyComposition | undefined> {
  const row = await db.bodyComposition.get(id);
  return row ? migrateAll([row])[0] : undefined;
}

export async function addBodyComposition(input: BodyCompositionInput): Promise<BodyComposition> {
  const row = toRow(newId('bodycomp'), input);
  await db.bodyComposition.add(row);
  return row;
}

export async function updateBodyComposition(
  id: string,
  patch: Partial<BodyCompositionInput>,
): Promise<BodyComposition | undefined> {
  return db.transaction('rw', db.bodyComposition, async () => {
    const current = await getBodyComposition(id);
    if (!current) return undefined;
    const next = bodyCompositionSchema.parse({ ...current, ...patch, id, updatedAt: nowIso() });
    await db.bodyComposition.put(next);
    return next;
  });
}

export async function deleteBodyComposition(id: string): Promise<void> {
  await db.bodyComposition.delete(id);
}

/** A row read from Health Connect, matched on its Health Connect id so re-reads never duplicate. */
export async function upsertBodyCompositionBySource(
  input: BodyCompositionInput & { healthConnectId: string },
  source: BodyCompositionSource = 'healthConnect',
): Promise<BodyComposition> {
  return db.transaction('rw', db.bodyComposition, async () => {
    const all = migrateAll(await db.bodyComposition.toArray());
    const existing = all.find((row) => row.healthConnectId === input.healthConnectId);
    if (existing) {
      // Mass fields the import does not carry (e.g. a hand-edited muscle mass) are
      // converted into the incoming unit first, never silently reinterpreted.
      const next = bodyCompositionSchema.parse({
        ...inUnit(existing, input.unit),
        ...input,
        source,
        updatedAt: nowIso(),
      });
      await db.bodyComposition.put(next);
      return next;
    }
    const row = toRow(newId('bodycomp'), { ...input, source });
    await db.bodyComposition.add(row);
    return row;
  });
}

/**
 * Writes the 10 Dec 2026 baseline once, in the user's unit. Idempotent: a fixed id
 * plus a meta flag, so a second call (StrictMode, a second tab) writes nothing and a
 * baseline the user deliberately deleted is never recreated. Must run inside a
 * transaction that includes `db.bodyComposition` and `db.meta`, or on its own.
 */
export async function ensureBodyCompositionBaseline(unit: WeightUnit): Promise<boolean> {
  return db.transaction('rw', db.bodyComposition, db.meta, async () => {
    if ((await db.meta.get(BODY_COMPOSITION_BASELINE_META_KEY)) != null) return false;
    if ((await db.bodyComposition.get(BODY_COMPOSITION_BASELINE_ID)) == null) {
      await db.bodyComposition.put(
        toRow(BODY_COMPOSITION_BASELINE_ID, inUnit(BASELINE_BODY_COMPOSITION, unit)),
      );
    }
    await db.meta.put({ key: BODY_COMPOSITION_BASELINE_META_KEY, value: nowIso() });
    return true;
  });
}

export interface WeeklyBodyCompositionAverage {
  /** Monday of the week, yyyy-MM-dd. */
  weekStart: string;
  /** Measurements that week. */
  count: number;
  unit: WeightUnit;
  /** Mean of each metric over the measurements that recorded it; null when none did. */
  averages: Record<AveragedField, number | null>;
}

/**
 * Weekly (Monday-start) means, oldest week first, with masses in `unit`. A metric
 * is averaged only over the entries that recorded it, so a tape-only entry does not
 * drag the weekly weight towards zero.
 */
export function weeklyAverages(
  entries: BodyCompositionInput[],
  unit: WeightUnit,
): WeeklyBodyCompositionAverage[] {
  const byWeek = new Map<string, BodyCompositionInput[]>();
  for (const entry of entries) {
    const week = format(startOfWeek(parseISO(entry.date), { weekStartsOn: 1 }), 'yyyy-MM-dd');
    byWeek.set(week, [...(byWeek.get(week) ?? []), inUnit(entry, unit)]);
  }
  return [...byWeek.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([weekStart, rows]) => {
      const averages = {} as Record<AveragedField, number | null>;
      for (const field of AVERAGED_FIELDS) {
        const values = rows.map((r) => r[field]).filter((v): v is number => v != null);
        averages[field] =
          values.length === 0
            ? null
            : Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 1000) / 1000;
      }
      return { weekStart, count: rows.length, unit, averages };
    });
}

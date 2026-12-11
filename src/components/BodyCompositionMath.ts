import { addDays, format, parseISO } from 'date-fns';
import {
  AVERAGED_FIELDS,
  BODY_COMPOSITION_BASELINE_ID,
  LB_PER_KG,
  inUnit,
  type AveragedField,
  type BodyCompositionInput,
  type WeeklyBodyCompositionAverage,
} from '@/db/bodyComposition';
import type { BodyComposition, WeightUnit } from '@/types';

/**
 * Pure helpers behind the body-composition card and form: metric metadata, the
 * derived-field arithmetic and the week-over-week comparisons. Kept out of the
 * .tsx files so they can be unit-tested without rendering.
 */

/** Height used for BMI and waist-to-height when an entry does not record one (brief §13). */
export const DEFAULT_HEIGHT_CM = 200;

export interface MetricMeta {
  field: AveragedField;
  label: string;
  /** Short label for chips and table rows. */
  short: string;
  /** Mass metrics take the unit; others carry a fixed suffix. */
  mass: boolean;
  suffix: string;
  decimals: number;
}

export const METRICS: readonly MetricMeta[] = [
  { field: 'weight', label: 'Weight', short: 'Weight', mass: true, suffix: '', decimals: 1 },
  {
    field: 'bodyFatPercent',
    label: 'Body fat',
    short: 'Body fat',
    mass: false,
    suffix: '%',
    decimals: 1,
  },
  {
    field: 'fatMass',
    label: 'Body fat mass',
    short: 'Fat mass',
    mass: true,
    suffix: '',
    decimals: 1,
  },
  {
    field: 'fatFreeMass',
    label: 'Fat-free body weight',
    short: 'Fat-free',
    mass: true,
    suffix: '',
    decimals: 1,
  },
  {
    field: 'muscleMass',
    label: 'Estimated muscle mass',
    short: 'Muscle',
    mass: true,
    suffix: '',
    decimals: 1,
  },
  {
    field: 'skeletalMusclePercent',
    label: 'Skeletal muscle',
    short: 'Skeletal',
    mass: false,
    suffix: '%',
    decimals: 1,
  },
  { field: 'bmi', label: 'BMI', short: 'BMI', mass: false, suffix: '', decimals: 1 },
  {
    field: 'visceralFat',
    label: 'Visceral fat',
    short: 'Visceral',
    mass: false,
    suffix: '',
    decimals: 1,
  },
  { field: 'bmr', label: 'BMR', short: 'BMR', mass: false, suffix: ' kcal', decimals: 0 },
  {
    field: 'waistCm',
    label: 'Abdominal circumference (at the belly button)',
    short: 'Waist',
    mass: false,
    suffix: ' cm',
    decimals: 1,
  },
  {
    field: 'waistToHeight',
    label: 'Waist-to-height ratio',
    short: 'Waist/height',
    mass: false,
    suffix: '',
    decimals: 3,
  },
];

export const METRIC_BY_FIELD = Object.fromEntries(METRICS.map((m) => [m.field, m])) as Record<
  AveragedField,
  MetricMeta
>;

/** Fields the form computes from others; each stays editable. */
export const DERIVED_FIELDS = ['fatMass', 'fatFreeMass', 'bmi', 'waistToHeight'] as const;
export type DerivedField = (typeof DERIVED_FIELDS)[number];

/** Rounds half away from zero, so a loss and a gain of the same size print alike. */
const roundTo = (value: number, decimals: number) => {
  const f = 10 ** decimals;
  return (Math.sign(value) * Math.round(Math.abs(value) * f)) / f;
};

export function unitSuffix(meta: MetricMeta, unit: WeightUnit): string {
  return meta.mass ? ` ${unit}` : meta.suffix;
}

export function formatMetric(value: number | null | undefined, meta: MetricMeta, unit: WeightUnit) {
  if (value == null) return '—';
  return `${roundTo(value, meta.decimals).toFixed(meta.decimals)}${unitSuffix(meta, unit)}`;
}

/** Signed difference, e.g. "+0.4", "−1.2", "±0". */
export function formatDelta(value: number | null | undefined, meta: MetricMeta): string {
  if (value == null) return '—';
  const rounded = roundTo(value, meta.decimals);
  if (rounded === 0) return '±0';
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(meta.decimals)}`;
}

export interface DerivationInputs {
  unit: WeightUnit;
  weight: number | null;
  bodyFatPercent: number | null;
  /** The fat mass currently in the form (auto or typed), used for fat-free mass. */
  fatMass: number | null;
  waistCm: number | null;
  heightCm: number | null;
}

/**
 * What each derived field would be from the given inputs, or null when an input
 * is missing. Fat-free mass uses the form's fat mass so a hand-typed fat mass
 * flows through to it.
 */
export function deriveMetrics(inputs: DerivationInputs): Record<DerivedField, number | null> {
  const { unit, weight, bodyFatPercent, waistCm } = inputs;
  const height = inputs.heightCm ?? DEFAULT_HEIGHT_CM;
  const fatMassAuto =
    weight != null && bodyFatPercent != null ? roundTo((weight * bodyFatPercent) / 100, 1) : null;
  const fatMass = inputs.fatMass ?? fatMassAuto;
  const weightKg = weight == null ? null : unit === 'lb' ? weight / LB_PER_KG : weight;
  return {
    fatMass: fatMassAuto,
    fatFreeMass: weight != null && fatMass != null ? roundTo(weight - fatMass, 1) : null,
    bmi: weightKg != null && height > 0 ? roundTo(weightKg / (height / 100) ** 2, 1) : null,
    waistToHeight: waistCm != null && height > 0 ? roundTo(waistCm / height, 3) : null,
  };
}

/** The baseline the deltas are measured from: the seeded baseline, else the first entry. */
export function findBaseline(entries: BodyComposition[]): BodyComposition | undefined {
  return (
    entries.find((e) => e.source === 'baseline') ??
    entries.find((e) => e.id === BODY_COMPOSITION_BASELINE_ID) ??
    entries[0]
  );
}

export interface MetricComparison {
  value: number | null;
  vsBaseline: number | null;
  /** Against the calendar week immediately before; null when that week has no reading. */
  vsPrevious: number | null;
}

export interface WeekComparison {
  weekStart: string;
  /** Sunday of the week, yyyy-MM-dd. */
  weekEnd: string;
  count: number;
  /** The previous calendar week when it holds measurements, else null. */
  previousWeekStart: string | null;
  metrics: Record<AveragedField, MetricComparison>;
}

/**
 * Weekly averages (Mon–Sun, only weeks with at least one measurement) with each
 * metric's change against the baseline and against the previous calendar week.
 * Masses in `unit`. Oldest first.
 */
export function compareWeeks(
  weeks: WeeklyBodyCompositionAverage[],
  baseline: BodyCompositionInput | undefined,
  unit: WeightUnit,
): WeekComparison[] {
  const base = baseline ? inUnit(baseline, unit) : undefined;
  const byStart = new Map(weeks.map((w) => [w.weekStart, w]));
  return weeks.map((week) => {
    const prevStart = format(addDays(parseISO(week.weekStart), -7), 'yyyy-MM-dd');
    const previous = byStart.get(prevStart);
    const metrics = {} as Record<AveragedField, MetricComparison>;
    for (const field of AVERAGED_FIELDS) {
      const value = week.averages[field];
      const baseValue = base?.[field] ?? null;
      const prevValue = previous?.averages[field] ?? null;
      metrics[field] = {
        value,
        vsBaseline: value != null && baseValue != null ? value - baseValue : null,
        vsPrevious: value != null && prevValue != null ? value - prevValue : null,
      };
    }
    return {
      weekStart: week.weekStart,
      weekEnd: format(addDays(parseISO(week.weekStart), 6), 'yyyy-MM-dd'),
      count: week.count,
      previousWeekStart: previous ? prevStart : null,
      metrics,
    };
  });
}

/** "14/12" from "2026-12-14". */
export function shortDate(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${Number(d)}/${Number(m)}`;
}

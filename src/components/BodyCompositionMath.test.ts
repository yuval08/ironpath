import { describe, expect, it } from 'vitest';
import {
  BASELINE_BODY_COMPOSITION,
  weeklyAverages,
  type BodyCompositionInput,
} from '@/db/bodyComposition';
import {
  METRIC_BY_FIELD,
  compareWeeks,
  deriveMetrics,
  findBaseline,
  formatDelta,
  formatMetric,
} from './BodyCompositionMath';
import type { BodyComposition } from '@/types';

const row = (patch: Partial<BodyComposition>): BodyComposition => ({
  id: patch.id ?? `id-${patch.date}`,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  schemaVersion: 8,
  date: '2026-12-10',
  unit: 'lb',
  weight: null,
  bodyFatPercent: null,
  fatMass: null,
  fatFreeMass: null,
  muscleMass: null,
  skeletalMusclePercent: null,
  bmi: null,
  visceralFat: null,
  bmr: null,
  waistCm: null,
  waistToHeight: null,
  heightCm: null,
  notes: '',
  source: 'manual',
  healthConnectId: null,
  ...patch,
});

describe('deriveMetrics', () => {
  it('reproduces the §13 baseline from weight, body fat, waist and the default 200 cm height', () => {
    const d = deriveMetrics({
      unit: 'lb',
      weight: 200.4,
      bodyFatPercent: 16.1,
      fatMass: null,
      waistCm: 93,
      heightCm: null,
    });
    expect(d.fatMass).toBe(32.3);
    expect(d.fatFreeMass).toBe(168.1);
    expect(d.bmi).toBe(22.7);
    expect(d.waistToHeight).toBe(0.465);
  });

  it('uses a typed fat mass for fat-free weight and handles kg', () => {
    const d = deriveMetrics({
      unit: 'kg',
      weight: 90.9,
      bodyFatPercent: null,
      fatMass: 14.6,
      waistCm: null,
      heightCm: 200,
    });
    expect(d.fatMass).toBeNull();
    expect(d.fatFreeMass).toBe(76.3);
    expect(d.bmi).toBe(22.7);
    expect(d.waistToHeight).toBeNull();
  });

  it('returns nulls when inputs are missing', () => {
    expect(
      deriveMetrics({
        unit: 'lb',
        weight: null,
        bodyFatPercent: 16,
        fatMass: null,
        waistCm: null,
        heightCm: 0,
      }),
    ).toEqual({ fatMass: null, fatFreeMass: null, bmi: null, waistToHeight: null });
  });
});

describe('formatting', () => {
  it('formats values with units and signed deltas', () => {
    expect(formatMetric(200.44, METRIC_BY_FIELD.weight, 'lb')).toBe('200.4 lb');
    expect(formatMetric(0.4651, METRIC_BY_FIELD.waistToHeight, 'lb')).toBe('0.465');
    expect(formatMetric(null, METRIC_BY_FIELD.bmr, 'kg')).toBe('—');
    expect(formatDelta(-1.25, METRIC_BY_FIELD.waistCm)).toBe('−1.3');
    expect(formatDelta(0.4, METRIC_BY_FIELD.weight)).toBe('+0.4');
    expect(formatDelta(0.01, METRIC_BY_FIELD.weight)).toBe('±0');
    expect(formatDelta(null, METRIC_BY_FIELD.weight)).toBe('—');
  });
});

describe('findBaseline', () => {
  it('prefers the seeded baseline, else the first entry', () => {
    const first = row({ date: '2026-12-01' });
    const base = row({ date: '2026-12-10', source: 'baseline' });
    expect(findBaseline([first, base])).toBe(base);
    expect(findBaseline([first])).toBe(first);
    expect(findBaseline([])).toBeUndefined();
  });
});

describe('compareWeeks', () => {
  const entries: BodyCompositionInput[] = [
    BASELINE_BODY_COMPOSITION, // Thu 10 Dec, week of Mon 7 Dec
    { date: '2026-12-14', unit: 'lb', weight: 200, waistCm: 92.5 }, // Mon
    { date: '2026-12-20', unit: 'lb', weight: 199 }, // Sun, same ISO week
    { date: '2027-01-04', unit: 'lb', weight: 197 }, // two empty weeks later
  ];

  it('averages Mon–Sun weeks and compares with baseline and the previous week', () => {
    const weeks = compareWeeks(weeklyAverages(entries, 'lb'), BASELINE_BODY_COMPOSITION, 'lb');
    expect(weeks.map((w) => [w.weekStart, w.weekEnd, w.count])).toEqual([
      ['2026-12-07', '2026-12-13', 1],
      ['2026-12-14', '2026-12-20', 2],
      ['2027-01-04', '2027-01-10', 1],
    ]);

    const second = weeks[1]!;
    expect(second.previousWeekStart).toBe('2026-12-07');
    expect(second.metrics.weight.value).toBe(199.5);
    expect(second.metrics.weight.vsBaseline).toBeCloseTo(-0.9);
    expect(second.metrics.weight.vsPrevious).toBeCloseTo(-0.9);
    // Only one entry recorded the waist; the tape-free one does not dilute it.
    expect(second.metrics.waistCm.value).toBe(92.5);
    expect(second.metrics.waistCm.vsBaseline).toBeCloseTo(-0.5);
    // Not measured that week: no average, no delta.
    expect(second.metrics.bmr).toEqual({ value: null, vsBaseline: null, vsPrevious: null });

    const third = weeks[2]!;
    expect(third.previousWeekStart).toBeNull();
    expect(third.metrics.weight.vsPrevious).toBeNull();
    expect(third.metrics.weight.vsBaseline).toBeCloseTo(-3.4);
  });

  it('compares in the display unit when the baseline was recorded in lb', () => {
    const weeks = compareWeeks(
      weeklyAverages([{ date: '2026-12-15', unit: 'kg', weight: 90 }], 'kg'),
      BASELINE_BODY_COMPOSITION,
      'kg',
    );
    // 200.4 lb = 90.9 kg
    expect(weeks[0]!.metrics.weight.vsBaseline).toBeCloseTo(-0.9);
  });

  it('has no baseline deltas without a baseline', () => {
    const weeks = compareWeeks(weeklyAverages(entries.slice(1), 'lb'), undefined, 'lb');
    expect(weeks[0]!.metrics.weight.vsBaseline).toBeNull();
  });
});

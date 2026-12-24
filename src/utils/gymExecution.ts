import type {
  DropResult,
  DropSetPrescription,
  ExercisePrescription,
  ExerciseResult,
  RampStep,
  SetResult,
} from '@/types';

/** Which effort scale the exercise is logged against. */
export type EffortField = 'rpe' | 'rir';

/** Hypertrophy work is prescribed in RIR; the resilience block still logs RPE. */
export function effortFor(
  prescription: Pick<ExercisePrescription, 'progressionType' | 'targetRirLow' | 'targetRirHigh'>,
): EffortField {
  const { progressionType, targetRirLow, targetRirHigh } = prescription;
  if (progressionType === 'double' || progressionType === 'bandAssist') return 'rir';
  return targetRirLow != null || targetRirHigh != null ? 'rir' : 'rpe';
}

/**
 * A per-side hold is only as long as its shorter side, so `durationSeconds` carries
 * the minimum — every reader built before schema v8 (PRs, export, the watch) keeps
 * working, while the two sides stay recorded on their own fields.
 */
export function withSideDuration(set: SetResult): SetResult {
  if (set.durationLeft === undefined && set.durationRight === undefined) return set;
  const sides = [set.durationLeft, set.durationRight].filter(
    (v): v is number => typeof v === 'number',
  );
  return { ...set, durationSeconds: sides.length ? Math.min(...sides) : null };
}

/**
 * Pure rules for the Phase 4 gym engine: prescribed ramp sets (reps @ % of the
 * working weight), drop segments that extend one working set, and the rest each
 * of them may or may not start. The UI, `nextUp` and the export all read these so
 * the phone never shows one thing and notifies another.
 */

/** Nearest multiple of the exercise's load step; 0.5 when the step is unknown. */
export function roundToStep(value: number, step: number | null | undefined): number {
  const size = step != null && step > 0 ? step : 0.5;
  return Math.round(Math.round(value / size) * size * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Ramp (warm-up) sets                                                 */
/* ------------------------------------------------------------------ */

/**
 * The working weight a ramp is a percentage of: today's first working set when it
 * carries a weight (typed, or prefilled from the plan), otherwise the heaviest
 * working set last time.
 */
export function rampBaseWeight(
  result: ExerciseResult,
  previous: ExerciseResult | null | undefined,
): number | null {
  const today = result.sets.find((s) => !s.isWarmUp && s.weight != null)?.weight;
  if (today != null && today > 0) return today;
  const last = (previous?.sets ?? [])
    .filter((s) => !s.isWarmUp && s.completed && typeof s.weight === 'number')
    .map((s) => s.weight as number);
  if (last.length) return Math.max(...last);
  return result.recommendedWeight ?? null;
}

/** "≈ X" for one ramp step, rounded to the load step; null when unloaded or unknown. */
export function rampStepWeight(
  step: RampStep,
  workingWeight: number | null,
  increment: number | null | undefined,
): number | null {
  if (step.percent == null || workingWeight == null || workingWeight <= 0) return null;
  return roundToStep((workingWeight * step.percent) / 100, increment);
}

/**
 * "12 reps @ 40% ≈ 55 lb", "12 reps @ 40%" without a weight, "5 reps · easier" when
 * unloaded, "Light set · easier" when the prescription gives no rep count.
 */
export function rampStepLabel(step: RampStep, weight: number | null, unit: string): string {
  const reps = step.reps != null ? `${step.reps} reps` : 'Light set';
  if (step.percent == null) return `${reps} · easier than working sets`;
  return weight != null
    ? `${reps} @ ${step.percent}% ≈ ${weight} ${unit}`
    : `${reps} @ ${step.percent}%`;
}

/**
 * Seconds of rest completing a ramp set starts. Only the LAST ramp set starts one
 * (`rampRestSeconds`), and only before any working set — ticking a forgotten ramp
 * row later must not interrupt the working sets with a timer.
 */
export function rampRestAfter(prescription: ExercisePrescription, sets: SetResult[]): number {
  const seconds = prescription.rampRestSeconds ?? 0;
  if (seconds <= 0) return 0;
  const ramp = sets.filter((s) => s.isWarmUp);
  if (!ramp.length || !ramp.every((s) => s.completed)) return 0;
  if (sets.some((s) => !s.isWarmUp && s.completed)) return 0;
  return seconds;
}

/* ------------------------------------------------------------------ */
/* Drop sets                                                           */
/* ------------------------------------------------------------------ */

/** True when this week's prescription puts a drop after working set `workingIndex` (0-based). */
export function dropApplies(
  prescription: Pick<ExercisePrescription, 'dropSet'>,
  workingIndex: number,
): boolean {
  return prescription.dropSet != null && prescription.dropSet.setNumber === workingIndex + 1;
}

/** Reduced weight for drop `k` (1-based): weight x (1 - pct)^k, rounded to the load step. */
export function dropWeight(
  weight: number | null | undefined,
  dropSet: Pick<DropSetPrescription, 'reductionPercent'>,
  increment: number | null | undefined,
  k = 1,
): number | null {
  if (weight == null || weight <= 0) return null;
  return roundToStep(weight * (1 - dropSet.reductionPercent / 100) ** k, increment);
}

/** Blank drop segments for a just-completed working set, weights prefilled. */
export function newDrops(
  workingWeight: number | null | undefined,
  dropSet: DropSetPrescription,
  increment: number | null | undefined,
): DropResult[] {
  return Array.from({ length: Math.max(1, dropSet.drops) }, (_, i) => ({
    weight: dropWeight(workingWeight, dropSet, increment, i + 1),
    reps: null,
    rir: null,
    completed: false,
  }));
}

/** A completed working set whose drop segment is still owed: no rest yet. */
export function hasPendingDrop(set: SetResult): boolean {
  return set.completed && !!set.drops?.some((d) => !d.completed);
}

/** The working set and every drop it carries are done — rest may start. */
export function segmentFinished(set: SetResult): boolean {
  return set.completed && !hasPendingDrop(set);
}

/** Working sets finished including their drops: the round counter for supersets. */
export function finishedWorkingSets(result: ExerciseResult): number {
  return result.sets.filter((s) => !s.isWarmUp && segmentFinished(s)).length;
}

export function dropRepsLabel(dropSet: Pick<DropSetPrescription, 'repsLow' | 'repsHigh'>): string {
  return dropSet.repsLow === dropSet.repsHigh
    ? `${dropSet.repsHigh}`
    : `${dropSet.repsLow}-${dropSet.repsHigh}`;
}

/** "Drop: 45 lb × 8-12", or "Drop: -25% × 8-12" when no weight is known yet. */
export function dropLine(
  weight: number | null | undefined,
  dropSet: Pick<DropSetPrescription, 'repsLow' | 'repsHigh' | 'reductionPercent'>,
  unit: string,
): string {
  const load = weight != null ? `${weight} ${unit}` : `-${dropSet.reductionPercent}%`;
  return `Drop: ${load} × ${dropRepsLabel(dropSet)}`;
}

/**
 * Toggles drop `k`. Completing it fills an empty weight on the later drops of a
 * multi-drop chain from the weight actually used; typed weights are never touched.
 */
export function completeDrop(
  drops: DropResult[],
  k: number,
  dropSet: DropSetPrescription | null | undefined,
  increment: number | null | undefined,
): DropResult[] {
  const next = drops.map((d, i) => (i === k ? { ...d, completed: !d.completed } : d));
  const done = next[k];
  if (!done?.completed || !dropSet) return next;
  return next.map((d, i) =>
    i > k && !d.completed && d.weight == null && done.weight != null
      ? { ...d, weight: dropWeight(done.weight, dropSet, increment, i - k) }
      : d,
  );
}

/**
 * Every working set done, drops included. `ExerciseResult.completed` is recomputed
 * from the working sets alone when a patch is stored, so screens that must keep an
 * exercise open while its drop is owed read this instead.
 */
export function exerciseFinished(result: ExerciseResult): boolean {
  const working = result.sets.filter((s) => !s.isWarmUp);
  return working.length > 0 && working.every(segmentFinished);
}

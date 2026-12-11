import { exerciseName } from '@/data/exercises';
import { bandName, setHint } from './doubleProgression';
import type { BandLabels } from './doubleProgression';
import {
  dropApplies,
  dropLine,
  dropWeight,
  hasPendingDrop,
  rampBaseWeight,
  rampStepLabel,
  rampStepWeight,
} from './gymExecution';
import { performedExerciseId } from './stats';
import { prescriptionGroups } from './workoutExecution';
import type { ExercisePrescription, ExerciseResult, WorkoutDay, WorkoutSession } from '@/types';

/** What to get ready for while resting. */
export interface NextUp {
  /**
   * 'set' continues an exercise already started; 'exercise' moves to a new one;
   * 'ramp' is a prescribed warm-up set; 'drop' is the drop segment owed right now.
   */
  kind: 'set' | 'exercise' | 'ramp' | 'drop';
  /** "A2 · Bench press" */
  title: string;
  /** "Set 3 of 4 · 8-12 reps · 60 kg" */
  detail: string;
}

const owes = (result: ExerciseResult) =>
  !result.skippedReason && result.sets.some((s) => !s.isWarmUp && !s.completed);

const doneCount = (result: ExerciseResult) =>
  result.sets.filter((s) => !s.isWarmUp && s.completed).length;

/** A prescribed ramp is still ahead: nothing working has been done yet. */
const owesRamp = (prescription: ExercisePrescription, result: ExerciseResult) =>
  !result.skippedReason &&
  !!prescription.rampPlan?.length &&
  doneCount(result) === 0 &&
  result.sets.some((s) => s.isWarmUp && !s.completed);

/** "8-12" reads as a rep range only with its unit; durations already carry one. */
function targetLabel(planned: string): string {
  return planned.replace(/^(\d+(?:-\d+)?)( per side)?$/, '$1 reps$2');
}

/** Heading for the rest overlay and the notification: "Next set", "Drop set", … */
export function nextUpHeading(next: Pick<NextUp, 'kind'>): string {
  switch (next.kind) {
    case 'set':
      return 'Next set';
    case 'drop':
      return 'Drop set — no rest';
    case 'ramp':
      return 'Warm-up';
    default:
      return 'Next exercise';
  }
}

/**
 * The next thing to do, in program order. A drop segment that is owed comes first
 * (it follows its working set with no rest). Then, inside a group, a prescribed
 * ramp that has not been done; then the member with the fewest completed sets,
 * which walks A1 -> A2 -> A1 and lets the longer member of an uneven pairing
 * finish alone.
 */
export function nextUp(
  day: WorkoutDay | undefined,
  session: WorkoutSession,
  previousFor: (exerciseId: string) => ExerciseResult | null,
  weightUnit: string,
  bandLabels?: BandLabels,
): NextUp | null {
  if (!day) return null;
  for (const group of prescriptionGroups(day)) {
    const members = group.flatMap((prescription) => {
      const result = session.results.find((r) => r.prescriptionId === prescription.id);
      return result ? [{ prescription, result }] : [];
    });
    const titleOf = (prescription: ExercisePrescription, result: ExerciseResult) => {
      const name = exerciseName(performedExerciseId(result));
      return prescription.slot ? `${prescription.slot} · ${name}` : name;
    };

    for (const { prescription, result } of members) {
      const set = result.sets.find((s) => !s.isWarmUp && hasPendingDrop(s));
      const drop = set?.drops?.find((d) => !d.completed);
      if (!set || !drop || !prescription.dropSet) continue;
      return {
        kind: 'drop',
        title: titleOf(prescription, result),
        detail: `${dropLine(drop.weight, prescription.dropSet, weightUnit)} · RIR ${prescription.dropSet.targetRir}`,
      };
    }

    const ramping = members.find((m) => owesRamp(m.prescription, m.result));
    if (ramping) {
      const { prescription, result } = ramping;
      const ramp = result.sets.filter((s) => s.isWarmUp);
      const index = ramp.findIndex((s) => !s.completed);
      const step = prescription.rampPlan![index];
      const base = rampBaseWeight(result, previousFor(performedExerciseId(result)));
      const parts = [`Warm-up ${index + 1} of ${ramp.length}`];
      if (step)
        parts.push(
          rampStepLabel(step, rampStepWeight(step, base, prescription.weightIncrement), weightUnit),
        );
      if (index === ramp.length - 1 && (prescription.rampRestSeconds ?? 0) > 0)
        parts.push(`then ${prescription.rampRestSeconds} s rest`);
      return { kind: 'ramp', title: titleOf(prescription, result), detail: parts.join(' · ') };
    }

    const candidates = members.filter((m) => owes(m.result));
    if (!candidates.length) continue;
    const { prescription, result } = candidates.reduce((best, c) =>
      doneCount(c.result) < doneCount(best.result) ? c : best,
    );
    const working = result.sets.filter((s) => !s.isWarmUp);
    const index = working.findIndex((s) => !s.completed);
    const set = working[index]!;
    const exerciseId = performedExerciseId(result);
    const hint = setHint(previousFor(exerciseId), index);
    const weight = set.weight ?? hint?.weight ?? result.recommendedWeight;
    const band = set.band ?? hint?.band ?? prescription.recommendedBand;
    const load =
      weight != null
        ? `${weight} ${weightUnit}`
        : band != null && band !== 'none'
          ? `${bandName(band, bandLabels)} band`
          : null;
    // The working set that carries this week's drop says so, so the rest before it
    // (and its notification) already announce the reduced load.
    const thenDrop =
      prescription.dropSet && dropApplies(prescription, index) && set.drops === undefined
        ? `+ ${dropLine(
            dropWeight(weight, prescription.dropSet, prescription.weightIncrement),
            prescription.dropSet,
            weightUnit,
          )}`
        : null;
    return {
      kind: doneCount(result) > 0 ? 'set' : 'exercise',
      title: titleOf(prescription, result),
      detail: [
        `Set ${index + 1} of ${working.length}`,
        targetLabel(result.plannedReps),
        load,
        thenDrop,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  }
  return null;
}

/** One line for notifications: "Next set: Bench press · Set 3 of 4 · 8-12 reps". */
export function nextUpLine(next: NextUp | null | undefined): string | null {
  if (!next) return null;
  return `${nextUpHeading(next)}: ${next.title} · ${next.detail}`;
}

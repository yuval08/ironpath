import type { ExercisePrescription } from '@/types';

/**
 * Session-length estimation, shared by every program so one change to the
 * model moves both plans at once. A program that estimates its own length
 * differently from its neighbour is a program whose 45-55 min promise is
 * unverifiable.
 */

export interface WarmUpItem {
  id: string;
  label: string;
  exerciseId?: string;
}

/**
 * Pacing defaults. These match the Movement & Joint Resilience block, whose
 * work is mobility, bodyweight and light band drills done at a brisk clip.
 */
const DEFAULT_SECONDS_PER_REP = 3;
/** Walking to the rack, setting a band, changing the treadmill direction. */
const DEFAULT_TRANSITION_SECONDS = 30;
/**
 * Moving between the stations of a superset, every round. Defaults to 0 so the
 * resilience block's long-standing estimates do not shift under it; the
 * hypertrophy program opts in, where the two stations are real machines across
 * a gym floor rather than a mat and a band.
 */
const DEFAULT_INTRA_SUPERSET_SECONDS = 0;
/** A ramp set is one light set with almost no time under tension, plus the plate change. */
const SECONDS_PER_RAMP_SET = 25;
/** Changing the load between two prescribed ramp sets (no rest timer runs). */
const RAMP_LOAD_CHANGE_SECONDS = 20;
/** Moving the pin or racking lighter dumbbells for a drop: no rest, but not instant. */
const DROP_LOAD_CHANGE_SECONDS = 10;

/**
 * Per-program pacing. A program that trains differently takes a different
 * amount of time per rep, and the estimate is DISPLAYED to the user as the
 * session target — so an inherited constant is not a harmless default, it is a
 * wrong number on the workout screen.
 *
 * Do not unify `secondsPerRep` across the programs. Hypertrophy sets are loaded
 * and run a controlled eccentric (roughly 4 s/rep); resilience work is
 * bodyweight and mobility at roughly 3 s/rep. Collapsing the two would make one
 * program's target dishonest, and an under-estimate is the dangerous direction:
 * it makes sessions look like they have room they do not have.
 */
export interface TimingOptions {
  secondsPerRep?: number;
  transitionSeconds?: number;
  intraSupersetSeconds?: number;
}

/** Total length of an interval session: warm-up + cycles x (work + recover) + cool-down. */
export function intervalTotalSeconds(p: Pick<ExercisePrescription, 'intervals'>): number {
  const plan = p.intervals;
  if (plan == null) return 0;
  return (
    plan.warmUpSeconds +
    plan.cycles * (plan.work.seconds + plan.recover.seconds) +
    plan.coolDownSeconds
  );
}

function workSeconds(p: ExercisePrescription, secondsPerRep: number): number {
  const sides = p.perSide ? 2 : 1;
  if (p.intervals != null) return intervalTotalSeconds(p);
  if (p.minutes != null) return p.minutes * 60;
  if (p.durationSecondsHigh != null) return p.durationSecondsHigh * sides;
  if (p.entryStyle === 'stepsPerDirection') return (p.repsHigh ?? 12) * 1.5 * 2;
  if (p.repsHigh != null) return p.repsHigh * secondsPerRep * sides;
  return 30;
}

/**
 * Warm-up ramp: each prescribed step costs its reps plus a load change, then the
 * `rampRestSeconds` timer before working set 1. Count-only ramps (older programs)
 * keep their flat per-set price so their estimates do not move.
 */
function rampSeconds(p: ExercisePrescription, secondsPerRep: number): number {
  const count = p.rampSets ?? 0;
  if (count === 0) return 0;
  const sets = p.rampPlan
    ? p.rampPlan.reduce(
        // A step without a rep count ("one light set") keeps the flat per-set price.
        (sum, step) =>
          sum +
          (step.reps != null
            ? step.reps * secondsPerRep + RAMP_LOAD_CHANGE_SECONDS
            : SECONDS_PER_RAMP_SET),
        0,
      )
    : count * SECONDS_PER_RAMP_SET;
  return sets + (p.rampRestSeconds ?? 0);
}

/** This week's drop segments: performed straight after their working set, no rest before. */
function dropSeconds(p: ExercisePrescription, secondsPerRep: number): number {
  const drop = p.dropSet;
  if (drop == null) return 0;
  const sides = p.perSide ? 2 : 1;
  return drop.drops * (drop.repsHigh * secondsPerRep * sides + DROP_LOAD_CHANGE_SECONDS);
}

/**
 * Two prescriptions belong to the same performed unit when they are explicitly
 * paired (`supersetKey`) or, for the older block-labelled program, when they
 * carry the same `blockLabel`. `supersetKey` wins wherever it is present so a
 * program can put two different supersets under one visual block heading.
 */
function chainable(a: ExercisePrescription, b: ExercisePrescription): boolean {
  if (a.supersetKey != null || b.supersetKey != null) return a.supersetKey === b.supersetKey;
  return a.blockLabel === b.blockLabel;
}

/**
 * Splits a day into the units actually performed back-to-back: a run of
 * prescriptions chained by `restSeconds: 0` inside one block. Rest only happens
 * at the end of a superset, so grouping drives the whole time estimate.
 */
export function supersetGroups(prescriptions: ExercisePrescription[]): ExercisePrescription[][] {
  const groups: ExercisePrescription[][] = [];
  let current: ExercisePrescription[] = [];
  for (const p of prescriptions) {
    const previous = current[current.length - 1];
    if (previous && !chainable(previous, p)) {
      groups.push(current);
      current = [];
    }
    current.push(p);
    if (p.restSeconds > 0) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Estimated session length at the TOP of every rep range — the worst case.
 * Excludes the warm-up, which is tracked separately (and for the hypertrophy
 * program happens outside the app entirely).
 *
 * Ramp sets are charged once per group, not once per round: you ramp into the
 * first working set and never again. Moving between superset stations IS
 * charged per round, because you really do walk it every round — but only in
 * rounds where two or more members still have a set; a member's work counts
 * only for its own `sets`.
 *
 * Prescribed ramps (`rampPlan`) are priced by their reps plus a load change,
 * and the `rampRestSeconds` timer after the last ramp set is added once. This
 * week's drop segments are charged at the top of their rep range. An interval
 * session counts its full warm-up + cycles + cool-down and no station change.
 */
export function estimateSessionMinutes(
  prescriptions: ExercisePrescription[],
  options: TimingOptions = {},
): number {
  const {
    secondsPerRep = DEFAULT_SECONDS_PER_REP,
    transitionSeconds = DEFAULT_TRANSITION_SECONDS,
    intraSupersetSeconds = DEFAULT_INTRA_SUPERSET_SECONDS,
  } = options;

  let seconds = 0;
  for (const group of supersetGroups(prescriptions)) {
    const rounds = Math.max(...group.map((p) => p.sets));
    const rest = group.reduce((sum, p) => sum + p.restSeconds, 0);
    const ramp = group.reduce((sum, p) => sum + rampSeconds(p, secondsPerRep), 0);
    const drops = group.reduce((sum, p) => sum + dropSeconds(p, secondsPerRep), 0);
    // An interval walk is one continuous session on one machine: no station change.
    const stations = group.filter((p) => p.intervals == null).length;
    for (let round = 1; round <= rounds; round += 1) {
      // Only members with a set left this round work it; an unpaired round (3+2
      // superset, round 3) has no second station to walk to.
      const active = group.filter((p) => p.sets >= round);
      const work = active.reduce((sum, p) => sum + workSeconds(p, secondsPerRep), 0);
      const walk = Math.max(0, active.length - 1) * intraSupersetSeconds;
      seconds += work + rest + walk;
    }
    seconds += transitionSeconds * stations + ramp + drops;
  }
  return Math.round(seconds / 60);
}

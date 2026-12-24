import { db, nowIso } from '@/db/db';
import { withSessionIdentity } from '@/utils/sessionIdentity';
import { performedExerciseId, resumedElapsed } from '@/utils/stats';
import {
  dropApplies,
  dropWeight,
  effortFor,
  newDrops,
  rampBaseWeight,
  rampStepWeight,
  segmentFinished,
  withSideDuration,
} from '@/utils/gymExecution';
import { migrateRecord } from '@/db/migrations';
import { prescriptionGroups } from '@/utils/workoutExecution';
import { EXERCISES, exerciseName } from '@/data/exercises';
import { bandName, previousHints, previousResult, setHint } from '@/utils/doubleProgression';
import type { BandLabels } from '@/utils/doubleProgression';
import type {
  ExercisePrescription,
  ExerciseResult,
  SetResult,
  UserSettings,
  WorkoutDay,
  WorkoutPlan,
  WorkoutSession,
} from '@/types';
import {
  canonical,
  WATCH_ALL_FIELDS,
  WATCH_SET_FIELDS,
  watchCommandSchema,
  watchMutationV2Schema,
  watchSnapshotSchema,
  watchSnapshotV2Schema,
} from './protocol';
import type {
  ResultCode,
  WatchMutationV2,
  WatchResult,
  WatchResultV2,
  WatchSetState,
  WatchSetStateExt,
  WatchSnapshot,
  WatchSnapshotV2,
  WatchStepV2,
} from './protocol';
import { mergeFields, same } from './mutations';
import { applyIntervalTap, intervalClock } from '@/utils/intervalTimer';
import {
  getReview,
  newReview,
  openReviews,
  putReview,
  resolveReviewRecord,
  reviewFields,
  allReviewFields,
} from './reviews';
import type { ReviewRecord } from './reviews';

export const WATCH_EPOCH_KEY = 'watch:epoch';
export const WATCH_SELECTED_KEY = 'watch:selected';
export const WATCH_CONTROL_KEY = 'watch:controlRevision';

export async function watchEpoch(): Promise<string> {
  const row = await db.meta.get(WATCH_EPOCH_KEY);
  if (typeof row?.value === 'string') return row.value;
  const value = crypto.randomUUID();
  await db.meta.put({ key: WATCH_EPOCH_KEY, value });
  return value;
}

export function setState(set: SetResult): WatchSetState {
  return {
    completed: set.completed,
    reps: set.reps,
    repsLeft: set.repsLeft,
    repsRight: set.repsRight,
    weight: set.weight,
    rpe: set.rpe,
    rir: set.rir,
  };
}

/** Base state plus every protocol-3 extension field (phone-side merge view). */
export function setStateExt(set: SetResult): Required<WatchSetStateExt> {
  const drop = set.drops?.[0];
  return {
    ...setState(set),
    durationSeconds: set.durationSeconds ?? null,
    durationLeft: set.durationLeft ?? null,
    durationRight: set.durationRight ?? null,
    dropWeight: drop?.weight ?? null,
    dropReps: drop?.reps ?? null,
    dropRir: drop?.rir ?? null,
    dropCompleted: drop?.completed ?? false,
    avgHeartRate: set.avgHeartRate ?? null,
    maxHeartRate: set.maxHeartRate ?? null,
  };
}

const DROP_KEYS = ['dropWeight', 'dropReps', 'dropRir', 'dropCompleted'] as const;
const EXT_SET_KEYS = [
  'durationSeconds',
  'durationLeft',
  'durationRight',
  'avgHeartRate',
  'maxHeartRate',
] as const;

/** Writes merged wire fields back onto a SetResult; `drop*` become `drops[0]`. */
export function applySetFields(set: SetResult, fields: Record<string, unknown>): SetResult {
  const next: SetResult = { ...set };
  for (const field of WATCH_SET_FIELDS)
    if (field in fields) (next as Record<string, unknown>)[field] = fields[field];
  for (const field of EXT_SET_KEYS)
    if (field in fields) (next as Record<string, unknown>)[field] = fields[field] ?? null;
  if (DROP_KEYS.some((key) => key in fields)) {
    const old = set.drops?.[0];
    const drop = {
      weight: (('dropWeight' in fields ? fields.dropWeight : old?.weight) ?? null) as number | null,
      reps: (('dropReps' in fields ? fields.dropReps : old?.reps) ?? null) as number | null,
      rir: (('dropRir' in fields ? fields.dropRir : old?.rir) ?? null) as number | null,
      completed: Boolean('dropCompleted' in fields ? fields.dropCompleted : old?.completed),
    };
    const empty = drop.weight == null && drop.reps == null && drop.rir == null && !drop.completed;
    const rest = set.drops?.slice(1) ?? [];
    // An undone (empty) only drop leaves no trace, so history matches a set that never dropped.
    if (empty && rest.length === 0) delete next.drops;
    else next.drops = [drop, ...rest];
  }
  return 'durationLeft' in fields || 'durationRight' in fields ? withSideDuration(next) : next;
}

/**
 * A working set completed on the watch owes this week's drop just as one ticked on
 * the phone does, so the exercise stays open and the phone shows the drop row. The
 * weight is left blank: a prefilled weight would make the watch's later drop edit
 * (whose `expected` may predate this commit) look like a field conflict.
 */
export function withOwedDrop(
  prescription: Pick<ExercisePrescription, 'dropSet'>,
  exercise: ExerciseResult,
  set: SetResult,
): SetResult {
  const dropSet = prescription.dropSet;
  if (!dropSet || !set.completed || set.isWarmUp || set.drops !== undefined) return set;
  const workingIndex = exercise.sets
    .filter((row) => !row.isWarmUp)
    .findIndex((row) => row.id === set.id);
  if (workingIndex < 0 || !dropApplies(prescription, workingIndex)) return set;
  return { ...set, drops: newDrops(null, dropSet, null) };
}

/** Entry styles the watch can log: v2 peers know reps only; protocol 3 adds timed sides and walks, 5 holds. */
export const WATCH_STYLES_V2 = ['reps', 'repsPerSide'];
export const WATCH_STYLES_EXT = [...WATCH_STYLES_V2, 'timePerSide', 'intervals', 'time'];

type StepV1 = WatchSnapshot['steps'][number];
interface OrderedStep {
  step: StepV1;
  prescription: ExercisePrescription;
  group: number;
  set: SetResult;
  result: ExerciseResult;
  /** 0-based index among the prescription's ramp sets; -1 for working sets. */
  rampIndex: number;
  /** 1-based working position; 0 for ramp sets. */
  working: number;
}

/** Same consecutive block/superset boundaries as the phone's exercise cards. */
function orderedSteps(day: WorkoutDay, session: WorkoutSession, unit: 'kg' | 'lb'): OrderedStep[] {
  const groups = prescriptionGroups(day);
  const steps: OrderedStep[] = [];
  const append = (p: ExercisePrescription, set: SetResult, rest: number, group: number) => {
    const result = session.results.find((row) => row.prescriptionId === p.id)!;
    if (result.skippedReason) return;
    const exerciseId = result.substitutionExerciseId ?? result.exerciseId;
    const def = EXERCISES.find((exercise) => exercise.id === exerciseId);
    const working = result.sets.filter((row) => !row.isWarmUp);
    const ramps = result.sets.filter((row) => row.isWarmUp);
    const rampIndex = set.isWarmUp ? ramps.indexOf(set) : -1;
    // A rest timer follows the LAST ramp set only (rampRestSeconds); none between ramp sets.
    const rampRest = set.isWarmUp && rampIndex === ramps.length - 1 ? (p.rampRestSeconds ?? 0) : 0;
    steps.push({
      prescription: p,
      group,
      set,
      result,
      rampIndex,
      working: set.isWarmUp ? 0 : working.indexOf(set) + 1,
      step: {
        setId: set.id!,
        prescriptionId: p.id,
        exerciseId,
        name: exerciseName(exerciseId),
        setNumber: set.setNumber,
        workingNumber: set.isWarmUp ? 0 : working.indexOf(set) + 1,
        workingTotal: working.length,
        isWarmUp: set.isWarmUp,
        entryStyle: p.entryStyle,
        loadType: def?.loadType ?? 'none',
        unit,
        target: result.plannedReps,
        recommendedWeight: result.recommendedWeight,
        band: set.band ?? null,
        restAfter: set.isWarmUp ? rampRest : rest,
        supported: ['reps', 'repsPerSide'].includes(p.entryStyle),
        actual: setState(set),
      },
    });
  };
  groups.forEach((prescriptions, group) => {
    const members = prescriptions
      .map((p) => ({ p, result: session.results.find((r) => r.prescriptionId === p.id) }))
      .filter((m) => m.result != null);
    const rounds = Math.min(...members.map((m) => m.p.sets));
    const groupRest = Math.max(0, ...members.map((m) => m.p.restSeconds));
    for (const { p, result } of members)
      for (const set of result!.sets.filter((s) => s.isWarmUp)) append(p, set, 0, group);
    for (let round = 0; round < rounds; round++) {
      for (const { p, result } of members) {
        const set = result!.sets.filter((s) => !s.isWarmUp)[round];
        if (set) append(p, set, p.restSeconds, group);
      }
    }
    for (const { p, result } of members) {
      for (const set of result!.sets.filter((s) => !s.isWarmUp).slice(rounds))
        append(p, set, groupRest, group);
    }
  });
  return steps;
}

export function executionSteps(
  day: WorkoutDay,
  session: WorkoutSession,
  unit: 'kg' | 'lb',
): WatchSnapshot['steps'] {
  return orderedSteps(day, session, unit).map((row) => row.step);
}

/** The exercise's last logged result in earlier sessions of the same plan, or null. */
export type PreviousFor = (exerciseId: string) => ExerciseResult | null;

/**
 * Protocol 3 additions for one step: prescriptions the watch needs and the matching actual fields.
 * Suggested ramp and drop weights use the phone's own rules (rampBaseWeight / dropWeight with the
 * previous session as fallback), so both screens show the same "≈ weight".
 */
function stepExtension(
  row: OrderedStep,
  previousFor?: PreviousFor,
  hintsFor: PreviousFor | undefined = previousFor,
): Partial<WatchStepV2> {
  const { prescription: p, set, step, result } = row;
  const ext: Partial<WatchStepV2> = {};
  const full = setStateExt(set);
  const actual: WatchSetStateExt = { ...step.actual };
  const previous = previousFor?.(performedExerciseId(result)) ?? null;
  const ramp = row.rampIndex >= 0;
  const hint = setHint(
    hintsFor?.(performedExerciseId(result)) ?? null,
    ramp ? row.rampIndex : row.working - 1,
    ramp,
  );
  ext.hint = {
    weight: hint?.weight ?? null,
    reps: hint?.reps ?? null,
    repsLeft: hint?.repsLeft ?? null,
    repsRight: hint?.repsRight ?? null,
    durationSeconds: hint?.durationSeconds ?? null,
    durationLeft: hint?.durationLeft ?? null,
    durationRight: hint?.durationRight ?? null,
    effort: effortFor(p),
  };
  const plan = ramp ? p.rampPlan?.[row.rampIndex] : undefined;
  if (plan) {
    ext.ramp = {
      reps: plan.reps,
      percent: plan.percent,
      note: plan.note?.slice(0, 120) ?? null,
      weight: rampStepWeight(plan, rampBaseWeight(result, previous), p.weightIncrement),
    };
  }
  if (p.dropSet && row.working === p.dropSet.setNumber) {
    // As the phone's "next up" line: today's weight, else last time's same set, else the plan's.
    const base = set.weight ?? setHint(previous, row.working - 1)?.weight ?? step.recommendedWeight;
    ext.drop = {
      drops: p.dropSet.drops,
      reductionPercent: p.dropSet.reductionPercent,
      repsLow: p.dropSet.repsLow,
      repsHigh: p.dropSet.repsHigh,
      targetRir: p.dropSet.targetRir,
      weight: dropWeight(base, p.dropSet, p.weightIncrement),
    };
    for (const key of DROP_KEYS) (actual as Record<string, unknown>)[key] = full[key];
  }
  if (p.entryStyle === 'timePerSide') {
    ext.timed = { low: p.durationSecondsLow ?? null, high: p.durationSecondsHigh ?? null };
    actual.durationLeft = full.durationLeft;
    actual.durationRight = full.durationRight;
  }
  if (p.entryStyle === 'time') {
    ext.timed = { low: p.durationSecondsLow ?? null, high: p.durationSecondsHigh ?? null };
    actual.durationSeconds = full.durationSeconds;
  }
  if (p.entryStyle === 'intervals' && p.intervals) {
    const segment = (s: NonNullable<ExercisePrescription['intervals']>['work']) => ({
      seconds: s.seconds,
      label: s.label.slice(0, 40),
      rpeLow: s.rpeLow,
      rpeHigh: s.rpeHigh,
    });
    ext.intervals = {
      warmUpSeconds: p.intervals.warmUpSeconds,
      cycles: p.intervals.cycles,
      work: segment(p.intervals.work),
      recover: segment(p.intervals.recover),
      coolDownSeconds: p.intervals.coolDownSeconds,
      slowFirst: true,
      // Protocol 4: the phone's clock, so the watch runs the same walk (stripped for older watches).
      clock: intervalClock(set.intervalLog ?? []),
    };
    actual.durationSeconds = full.durationSeconds;
    actual.avgHeartRate = full.avgHeartRate;
    actual.maxHeartRate = full.maxHeartRate;
  }
  ext.actual = actual;
  // Walks need their plan; timed sides need nothing more than the two duration fields.
  ext.supported =
    WATCH_STYLES_EXT.includes(p.entryStyle) && (p.entryStyle !== 'intervals' || !!p.intervals);
  return ext;
}

export interface StepOptions {
  bandLabels?: BandLabels;
  reviewSetIds?: ReadonlySet<string>;
  /** The watch listed protocol 3: add ramp/drop/timed/interval extensions. */
  extended?: boolean;
}

/** v1 ordering plus superset slot, group index, band display label and review flag. */
export function executionStepsV2(
  day: WorkoutDay,
  session: WorkoutSession,
  unit: 'kg' | 'lb',
  bandLabels?: BandLabels,
  reviewSetIds: ReadonlySet<string> = new Set(),
  extended = false,
  previousFor?: PreviousFor,
  /** History for the per-set hints; {@link previousHints} fills holes left by older sessions. */
  hintsFor?: PreviousFor,
): WatchStepV2[] {
  return orderedSteps(day, session, unit).map((row) => {
    const { step, prescription, group } = row;
    return {
      ...step,
      slot: prescription.slot?.slice(0, 8) ?? null,
      group,
      bandLabel:
        step.band && step.band !== 'none'
          ? bandName(step.band as Parameters<typeof bandName>[0], bandLabels).slice(0, 40)
          : null,
      review: reviewSetIds.has(step.setId),
      ...(extended ? stepExtension(row, previousFor, hintsFor) : {}),
    };
  });
}

interface SnapshotSource {
  session: WorkoutSession;
  day: WorkoutDay;
  settings: UserSettings | undefined;
  epoch: string;
  sequences: Record<string, number>;
  controlRevision: number;
}

/** Call inside a transaction over sessions, plans, settings and meta. */
async function snapshotSource(sessionId: string): Promise<SnapshotSource> {
  const raw = await db.sessions.get(sessionId);
  if (!raw || raw.status !== 'inProgress') throw new Error('Open an in-progress workout first.');
  const session = withSessionIdentity(migrateRecord(raw));
  if (!session.warmUpCompletedAt) throw new Error('Complete the warm-up on your phone first.');
  const plan = await db.plans.get(session.planId);
  const day = plan?.weeks.flatMap((week) => week.days).find((row) => row.id === session.dayId);
  if (!day) throw new Error('The workout plan is unavailable.');
  const settings = await db.settings.toCollection().first();
  const epoch = await watchEpoch();
  const prefix = `watch:sequence:${epoch}:`;
  const sequences = Object.fromEntries(
    (await db.meta.where('key').startsWith(prefix).toArray()).map((row) => [
      row.key.slice(prefix.length),
      Number(row.value),
    ]),
  );
  const controlRevision = Number((await db.meta.get(WATCH_CONTROL_KEY))?.value ?? 0);
  return { session, day, settings, epoch, sequences, controlRevision };
}

const UNDISPLAYABLE =
  'This workout contains values the watch cannot display. Review it on your phone.';

export async function createWatchSnapshot(sessionId: string): Promise<WatchSnapshot> {
  return db.transaction('rw', db.sessions, db.plans, db.settings, db.meta, async () => {
    const { session, day, settings, epoch, sequences, controlRevision } =
      await snapshotSource(sessionId);
    const parsed = watchSnapshotSchema.safeParse({
      protocolVersion: 1,
      epoch,
      sessionId,
      revision: session.syncRevision ?? 0,
      title: day.title,
      status: 'inProgress',
      elapsedSeconds: session.elapsedSeconds,
      controlRevision,
      vibrate: settings?.vibrateOnRestEnd ?? true,
      sequences,
      steps: executionSteps(day, session, settings?.weightUnit ?? 'lb'),
    });
    if (!parsed.success) throw new Error(UNDISPLAYABLE);
    const snapshot = parsed.data;
    if (new Set(snapshot.steps.map((step) => step.setId)).size !== snapshot.steps.length)
      throw new Error('This workout contains duplicate set identities.');
    await db.sessions.put(session);
    return snapshot;
  });
}

export interface SnapshotV2Options {
  freeze?: WatchSnapshotV2['freeze'];
  phone: WatchSnapshotV2['phone'];
  /** Phone stopwatch running at capture; defaults to the saved stopwatch state. */
  elapsedRunning?: boolean;
  /** The watch's hello lists protocol 3 (Phase 4 step extensions). */
  extended?: boolean;
}

function liveSet(session: WorkoutSession, setId: string) {
  for (const exercise of session.results) {
    const set = exercise.sets.find((row) => row.id === setId);
    if (set) return { exercise, set };
  }
  return undefined;
}

/** Built only from canonical data; reviews come from the phone review store (§1.4). */
export async function createWatchSnapshotV2(
  sessionId: string,
  options: SnapshotV2Options,
): Promise<WatchSnapshotV2> {
  return db.transaction('rw', db.sessions, db.plans, db.settings, db.meta, async () => {
    const { session, day, settings, epoch, sequences, controlRevision } =
      await snapshotSource(sessionId);
    const reviews = (await openReviews(sessionId)).slice(0, 50);
    // Same history the workout screen uses: earlier sessions of this plan only.
    const prior = options.extended
      ? (await db.sessions.where('planId').equals(session.planId).toArray()).filter(
          (s) => s.id !== session.id && s.startedAt < session.startedAt,
        )
      : [];
    const capturedAtWall = Date.now();
    const parsed = watchSnapshotV2Schema.safeParse({
      protocolVersion: 2,
      epoch,
      sessionId,
      revision: session.syncRevision ?? 0,
      controlRevision,
      title: day.title,
      status: 'inProgress',
      // Counted on from the phone's last stopwatch save, so both screens agree.
      elapsedSeconds: resumedElapsed(session, capturedAtWall),
      elapsedRunning: options.elapsedRunning ?? !session.timerPaused,
      capturedAtWall,
      vibrate: settings?.vibrateOnRestEnd ?? true,
      sequences,
      freeze: options.freeze ?? null,
      reviews: reviews.map((review) => {
        const live = liveSet(session, review.setId)?.set;
        return {
          id: review.id,
          setId: review.setId,
          origin: review.origin,
          code: review.code,
          reason: review.reason.slice(0, 512),
          fields: allReviewFields(review)
            .filter((row) =>
              (
                (options.extended ? WATCH_ALL_FIELDS : WATCH_SET_FIELDS) as readonly string[]
              ).includes(row.field),
            )
            .map((row) => ({
              field: row.field,
              phone: live
                ? ((setStateExt(live) as Record<string, unknown>)[row.field] ?? null)
                : row.phone,
              requested: row.requested,
              conflict: row.conflict,
            })),
        };
      }),
      phone: options.phone,
      steps: executionStepsV2(
        day,
        session,
        settings?.weightUnit ?? 'lb',
        settings?.bandLabels,
        new Set(reviews.map((review) => review.setId)),
        options.extended ?? false,
        (exerciseId) => previousResult(prior, exerciseId),
        (exerciseId) => previousHints(prior, exerciseId),
      ),
    });
    if (!parsed.success) throw new Error(UNDISPLAYABLE);
    const snapshot = parsed.data;
    if (new Set(snapshot.steps.map((step) => step.setId)).size !== snapshot.steps.length)
      throw new Error('This workout contains duplicate set identities.');
    await db.sessions.put(session);
    return snapshot;
  });
}

/** Command effect and replay ledger commit atomically; transport ACKs happen afterwards. */
export async function applyWatchCommand(commandId: string, input: unknown): Promise<WatchResult> {
  const parsed = watchCommandSchema.safeParse(input);
  if (!parsed.success) {
    const context = input as { epoch?: unknown; sessionId?: unknown } | null;
    return {
      commandId,
      epoch: typeof context?.epoch === 'string' ? context.epoch : '',
      sessionId: typeof context?.sessionId === 'string' ? context.sessionId : '',
      state: 'rejected',
      revision: 0,
      reason: 'Unsupported or invalid command.',
    };
  }
  const command = parsed.data;
  return db.transaction('rw', db.sessions, db.plans, db.meta, async () => {
    // A prior committed result describes the pre-restore timeline, not restored history.
    // Check the epoch before consulting replay evidence retained across restore.
    if (command.epoch !== (await watchEpoch())) {
      const result: WatchResult = {
        commandId,
        epoch: command.epoch,
        sessionId: command.sessionId,
        state: 'rejected',
        revision: 0,
        reason: 'The phone database was reset or restored. Start a fresh handoff.',
      };
      const key = `watch:recovery:${commandId}`;
      if (!(await db.meta.get(key))) await db.meta.put({ key, value: { command, result } });
      return result;
    }
    const ledgerKey = `watch:command:${commandId}`;
    const fingerprint = canonical(command);
    const old = (await db.meta.get(ledgerKey))?.value as
      { fingerprint: string; result: WatchResult } | undefined;
    if (old)
      return old.fingerprint === fingerprint
        ? old.result
        : {
            commandId,
            epoch: command.epoch,
            sessionId: command.sessionId,
            state: 'rejected',
            revision: 0,
            reason: 'Command ID was reused with different content.',
          };
    const raw = await db.sessions.get(command.sessionId);
    const session = raw ? withSessionIdentity(migrateRecord(raw)) : undefined;
    const revision = session?.syncRevision ?? 0;
    const result: WatchResult = {
      commandId,
      epoch: command.epoch,
      sessionId: command.sessionId,
      state: 'rejected',
      revision,
      reason: '',
    };
    const sequenceKey = `watch:sequence:${command.epoch}:${command.deviceId}`;
    const last = Number((await db.meta.get(sequenceKey))?.value ?? 0);
    if (command.epoch !== (await watchEpoch()))
      result.reason = 'The phone database was reset or restored. Start a fresh handoff.';
    else if (command.sequence > last + 1)
      return { ...result, state: 'deferred', reason: 'Waiting for an earlier command.' };
    else if (command.sequence <= last)
      result.reason = 'Sequence was already used by another command.';
    else if (!session || session.status !== 'inProgress')
      result.reason = 'The workout was removed or closed.';
    else {
      const exercise = session.results.find((row) => row.prescriptionId === command.prescriptionId);
      const set = exercise?.sets.find((row) => row.id === command.setId);
      const plan = await db.plans.get(session.planId);
      const prescription = plan?.weeks
        .flatMap((week) => week.days)
        .find((day) => day.id === session.dayId)
        ?.prescriptions.find((row) => row.id === command.prescriptionId);
      if (!exercise || !set) result.reason = 'The target set no longer exists.';
      else if (!prescription || !['reps', 'repsPerSide'].includes(prescription.entryStyle))
        result.reason = 'Log this exercise on the phone.';
      else if (
        command.baseRevision > revision ||
        canonical(setState(set)) !== canonical(command.expected) ||
        (exercise.substitutionExerciseId ?? exercise.exerciseId) !== command.exerciseId ||
        exercise.skippedReason
      ) {
        result.state = 'conflict';
        result.reason = 'This set changed on the phone. Review the pending watch action.';
      } else {
        const nextSet = { ...set, ...command.changes };
        const sets = exercise.sets.map((row) => (row.id === command.setId ? nextSet : row));
        const working = sets.filter((row) => !row.isWarmUp);
        const nextExercise = {
          ...exercise,
          sets,
          completed: working.length > 0 && working.every(segmentFinished),
        };
        const next = {
          ...session,
          syncRevision: revision + 1,
          updatedAt: nowIso(),
          results: session.results.map((row) =>
            row.prescriptionId === exercise.prescriptionId ? nextExercise : row,
          ),
        };
        await db.sessions.put(next);
        result.state = 'committed';
        result.revision = revision + 1;
      }
    }
    await db.meta.put({ key: ledgerKey, value: { fingerprint, command, result } });
    // Terminal conflicts/rejections consume their sequence too, so later independent sets can progress.
    if (command.epoch === (await watchEpoch()) && command.sequence === last + 1)
      await db.meta.put({ key: sequenceKey, value: command.sequence });
    return result;
  });
}

/* ------------------------------------------------------------------ */
/* v2 mutations (design §2.2)                                          */
/* ------------------------------------------------------------------ */

export type MutationOutcome = WatchResultV2 | { state: 'deferred'; opId: string };

const REASONS: Partial<Record<ResultCode, string>> = {
  fieldConflict: 'This set changed on the other device. Review it before logging it again.',
  setMissing: 'The target set no longer exists.',
  exerciseChanged: 'This exercise was substituted on the phone.',
  exerciseSkipped: 'This exercise was skipped on the phone.',
  unsupportedStyle: 'Log this exercise on the phone.',
  sessionClosed: 'The workout was removed or closed.',
  epochMismatch: 'The phone database was reset or restored. Start a fresh handoff.',
  sequenceReused: 'Sequence was already used by another command.',
  idReused: 'Command ID was reused with different content.',
  invalid: 'Unsupported or invalid command.',
};

function prescriptionFor(plan: WorkoutPlan | undefined, session: WorkoutSession, id: string) {
  return plan?.weeks
    .flatMap((week) => week.days)
    .find((day) => day.id === session.dayId)
    ?.prescriptions.find((row) => row.id === id);
}

const performed = (exercise: ExerciseResult) =>
  exercise.substitutionExerciseId ?? exercise.exerciseId;

/**
 * Canonical acceptance of a v2 watch mutation. Effect, ledger, sequence and review
 * commit in one transaction; the native result is queued by the caller afterwards.
 */
export async function applyWatchMutation(opId: string, input: unknown): Promise<MutationOutcome> {
  const context = (input ?? {}) as { epoch?: unknown; sessionId?: unknown };
  const text = (value: unknown, max: number) =>
    typeof value === 'string' && value.length <= max ? value : '';
  const outcome = (
    state: WatchResultV2['state'],
    code: ResultCode,
    extra: Partial<WatchResultV2> = {},
  ): WatchResultV2 => ({
    opId,
    epoch: text(context.epoch, 36),
    sessionId: text(context.sessionId, 512),
    state,
    code,
    revision: 0,
    reason: REASONS[code] ?? '',
    review: false,
    fields: [],
    ...extra,
  });
  const parsed = watchMutationV2Schema.safeParse(input);
  if (!parsed.success) return consumeInvalid(opId, input, outcome('rejected', 'invalid'));
  if (parsed.data.opId !== opId) return outcome('rejected', 'invalid');
  const mutation = parsed.data;
  return db.transaction('rw', db.sessions, db.plans, db.meta, async () => {
    if (mutation.epoch !== (await watchEpoch())) {
      const result = outcome('rejected', 'epochMismatch', { review: true });
      const key = `watch:recovery:${opId}`;
      if (!(await db.meta.get(key)))
        await db.meta.put({ key, value: { command: mutation, result } });
      return result;
    }
    const ledgerKey = `watch:command:${opId}`;
    const fingerprint = canonical(mutation);
    const old = (await db.meta.get(ledgerKey))?.value as
      { fingerprint: string; result: WatchResultV2 } | undefined;
    if (old) return old.fingerprint === fingerprint ? old.result : outcome('rejected', 'idReused');
    const sequenceKey = `watch:sequence:${mutation.epoch}:${mutation.deviceId}`;
    const last = Number((await db.meta.get(sequenceKey))?.value ?? 0);
    if (mutation.sequence > last + 1) return { state: 'deferred' as const, opId };
    const result = await decideMutation(mutation, last);
    await db.meta.put({ key: ledgerKey, value: { fingerprint, command: mutation, result } });
    // Terminal conflicts/rejections consume their sequence too (shared with v1).
    if (mutation.sequence === last + 1)
      await db.meta.put({ key: sequenceKey, value: mutation.sequence });
    return result;
  });
}

const invalidMutationIdentity = watchMutationV2Schema.innerType().pick({
  epoch: true,
  deviceId: true,
  sequence: true,
});

/**
 * The watch drops a rejected op, so a mutation this build cannot read must still use up its
 * sequence: otherwise every later set from that watch waits behind the gap forever. The raw
 * body stays stored as evidence.
 */
async function consumeInvalid(
  opId: string,
  input: unknown,
  result: WatchResultV2,
): Promise<MutationOutcome> {
  const identity = invalidMutationIdentity.strip().safeParse(input);
  if (!identity.success) return result;
  const { epoch, deviceId, sequence } = identity.data;
  return db.transaction('rw', db.meta, async () => {
    if (epoch !== (await watchEpoch())) return result;
    const key = `watch:sequence:${epoch}:${deviceId}`;
    const last = Number((await db.meta.get(key))?.value ?? 0);
    if (sequence > last + 1) return { state: 'deferred' as const, opId };
    if (sequence === last + 1) {
      await db.meta.put({ key: `watch:invalid:${opId}`, value: input });
      await db.meta.put({ key, value: sequence });
    }
    return result;
  });
}

/** Steps 4–8 of §2.2; writes the effect and any review record. */
async function decideMutation(mutation: WatchMutationV2, last: number): Promise<WatchResultV2> {
  const base = (
    state: WatchResultV2['state'],
    code: ResultCode,
    revision: number,
    extra: Partial<WatchResultV2> = {},
  ): WatchResultV2 => ({
    opId: mutation.opId,
    epoch: mutation.epoch,
    sessionId: mutation.sessionId,
    state,
    code,
    revision,
    reason: REASONS[code] ?? '',
    review: false,
    fields: [],
    ...extra,
  });
  if (mutation.sequence <= last) return base('rejected', 'sequenceReused', 0);
  const raw = await db.sessions.get(mutation.sessionId);
  const session = raw ? withSessionIdentity(migrateRecord(raw)) : undefined;
  const revision = session?.syncRevision ?? 0;
  const { target } = mutation;
  const record = async (
    code: ResultCode,
    fields: ReviewRecord['fields'] = [],
    exerciseId = target.exerciseId,
  ) => {
    await putReview(
      newReview({
        id: mutation.opId,
        origin: 'watch',
        sessionId: mutation.sessionId,
        setId: target.setId,
        prescriptionId: target.prescriptionId,
        exerciseId,
        code,
        reason: REASONS[code] ?? '',
        fields,
        expected: mutation.expected,
        requested: mutation.changes,
      }),
    );
  };
  if (!session || session.status !== 'inProgress') {
    // A late resolve has nothing new to keep; the original review stays as evidence.
    if (mutation.op !== 'resolve') await record('sessionClosed');
    return base('rejected', 'sessionClosed', revision, { review: true });
  }
  let resolving: ReviewRecord | undefined;
  if (mutation.op === 'resolve') {
    resolving = await getReview(mutation.resolves!);
    if (!resolving || resolving.resolution) return base('committed', 'noop', revision);
    if (mutation.keep === 'phone') {
      await resolveReviewRecord(resolving.id, 'kept', 'watch');
      return base('committed', 'ok', revision);
    }
  }
  /** A failed conditional resolve supersedes the old review with a fresh one. */
  const refuse = async (
    state: 'rejected' | 'conflict',
    code: ResultCode,
    fields: ReviewRecord['fields'] = [],
    exerciseId?: string,
  ) => {
    if (resolving) await resolveReviewRecord(resolving.id, 'superseded', 'watch');
    await record(code, fields, exerciseId);
    return base(state, code, revision, {
      review: true,
      fields: fields as WatchResultV2['fields'],
    });
  };
  const exercise = session.results.find((row) => row.prescriptionId === target.prescriptionId);
  const set = exercise?.sets.find((row) => row.id === target.setId);
  const prescription = prescriptionFor(
    await db.plans.get(session.planId),
    session,
    target.prescriptionId,
  );
  if (!exercise || !set || !prescription) return refuse('rejected', 'setMissing');
  if (performed(exercise) !== target.exerciseId)
    return refuse('conflict', 'exerciseChanged', [], performed(exercise));
  if (exercise.skippedReason) return refuse('rejected', 'exerciseSkipped');
  if (!WATCH_STYLES_EXT.includes(prescription.entryStyle))
    return refuse('rejected', 'unsupportedStyle');
  if (mutation.op === 'walk') {
    // A tap on the watch's walk: the phone's intervalLog is the one clock. Never a review.
    const tap = mutation.walk!;
    const log = set.intervalLog ?? [];
    const next =
      prescription.intervals && !set.completed
        ? applyIntervalTap(prescription.intervals, log, tap.action, tap.atWall, Date.now())
        : null;
    if (!next || same(next, log)) return base('committed', 'noop', revision);
    await db.sessions.put({
      ...session,
      syncRevision: revision + 1,
      updatedAt: nowIso(),
      results: session.results.map((row) =>
        row.prescriptionId === exercise.prescriptionId
          ? {
              ...exercise,
              sets: exercise.sets.map((row) =>
                row.id === set.id ? { ...row, intervalLog: next } : row,
              ),
            }
          : row,
      ),
    });
    return base('committed', 'ok', revision + 1);
  }
  const current = setStateExt(set);
  const merged = mergeFields(current, mutation.expected, mutation.changes);
  if (merged.outcome === 'conflict')
    return refuse(
      'conflict',
      'fieldConflict',
      reviewFields(current, mutation.changes, merged.conflicts),
    );
  if (resolving) await resolveReviewRecord(resolving.id, 'applied', 'watch');
  if (merged.outcome === 'noop') return base('committed', 'noop', revision);
  // Only the fields the merge changed, so untouched optional fields stay absent.
  const applied = Object.fromEntries(
    Object.entries(merged.result).filter(
      ([key, value]) => !same(value, (current as Record<string, unknown>)[key]),
    ),
  );
  const sets = exercise.sets.map((row) =>
    row.id === set.id ? withOwedDrop(prescription, exercise, applySetFields(row, applied)) : row,
  );
  const working = sets.filter((row) => !row.isWarmUp);
  await db.sessions.put({
    ...session,
    syncRevision: revision + 1,
    updatedAt: nowIso(),
    results: session.results.map((row) =>
      row.prescriptionId === exercise.prescriptionId
        ? { ...exercise, sets, completed: working.length > 0 && working.every(segmentFinished) }
        : row,
    ),
  });
  return base('committed', 'ok', revision + 1);
}

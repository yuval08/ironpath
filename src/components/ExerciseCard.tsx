import { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  Timer,
} from 'lucide-react';
import { exerciseName, getExercise } from '@/data/exercises';
import { painLevel } from '@/utils/stats';
import { acceptSetHints, SetRow } from './SetRow';
import { asksAfterSet } from './SetLoggedSheet';
import { HoldTimerSheet } from './HoldTimerSheet';
import { ExerciseOptionsSheet, hasExerciseOptions } from './ExerciseOptionsSheet';
import { HistoryLine } from './HistoryLine';
import { ProgressionBanner } from './ProgressionBanner';
import { BandPicker } from './BandPicker';
import { IntervalWalkCard, isIntervalWalk } from './IntervalWalkCard';
import { setHint } from '@/utils/doubleProgression';
import { withHeldSeconds } from '@/utils/holdTimer';
import { primeAlertAudio } from '@/hooks/useTimers';
import {
  completeDrop,
  dropApplies,
  dropLine,
  dropRepsLabel,
  dropWeight,
  effortFor,
  hasPendingDrop,
  newDrops,
  rampBaseWeight,
  rampRestAfter,
  rampStepLabel,
  rampStepWeight,
  exerciseFinished,
  segmentFinished,
} from '@/utils/gymExecution';
import type {
  BandLabels,
  PerformanceSnapshot,
  ProgressionVerdict,
} from '@/utils/doubleProgression';
import type {
  BandResistance,
  DropResult,
  LoadType,
  ExercisePrescription,
  ExerciseResult,
  SetResult,
} from '@/types';

interface Props {
  prescription: ExercisePrescription;
  result: ExerciseResult;
  weightUnit: string;
  isCurrent: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onChange: (next: ExerciseResult) => void;
  onRest: (seconds: number) => void;
  /** Last logged performance of this exercise, for the history line. */
  lastSnapshot?: PerformanceSnapshot | null;
  /** The last time this exercise was logged; its sets become the row placeholders. */
  previous?: ExerciseResult | null;
  /** Recent performances, newest first, for the history in the options sheet. */
  history?: PerformanceSnapshot[];
  /** Verdict from the previous session; only 'ready' renders a banner. */
  verdict?: ProgressionVerdict | null;
  bandLabels?: BandLabels;
  /**
   * Rounds this exercise is performed paired with the rest of its superset —
   * `min(sets)` across the group. Sets past it are straight sets.
   */
  pairedRounds?: number | null;
  /** Rest to take on the straight sets that outlast the pairing. */
  straightRestSeconds?: number | null;
  /** Shown after a set when another superset slot comes next instead of rest. */
  nextHint?: string | null;
  /**
   * Called when a working set and any drop it carries are finished. `completed`
   * is false when one is un-ticked again.
   */
  onSetToggled?: (completed: boolean) => void;
  /** A working set was ticked here without its reps or effort typed: ask for them. */
  onSetLogged?: (setId: string) => void;
  /**
   * Rest to start once a working segment is finished. A superset supplies its own
   * (group rest after the round, none mid-round); straight exercises use the
   * prescription.
   */
  restAfter?: (next: ExerciseResult) => number;
}

/** A drop segment shown through the normal set row: weight, reps and RIR. */
function dropAsSet(parent: SetResult, drop: DropResult): SetResult {
  return {
    setNumber: parent.setNumber,
    reps: drop.reps,
    repsLeft: null,
    repsRight: null,
    weight: drop.weight,
    durationSeconds: null,
    distanceMeters: null,
    treadmillMinutes: null,
    treadmillSpeed: null,
    treadmillIncline: null,
    rpe: null,
    rir: drop.rir,
    completed: drop.completed,
    isWarmUp: false,
  };
}

export function ExerciseCard({
  prescription,
  result,
  weightUnit,
  isCurrent,
  expanded,
  onToggleExpand,
  onChange,
  onRest,
  lastSnapshot = null,
  previous = null,
  history = [],
  verdict = null,
  bandLabels,
  pairedRounds = null,
  straightRestSeconds = null,
  nextHint = null,
  onSetToggled,
  onSetLogged,
  restAfter,
}: Props) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  /** Index in `result.sets` of the hold being timed. */
  const [timing, setTiming] = useState<number | null>(null);
  const activeId = result.substitutionExerciseId ?? result.exerciseId;
  const def = getExercise(activeId);
  const painFlag = painLevel(result.painDuring) === 'red';
  const optionsSet = hasExerciseOptions(result);
  const effort = effortFor(prescription);

  // Ramp sets are logged for context only: they never count toward the x/y
  // counter, completion, or anything sessionProgress can see.
  const ramp = result.sets.filter((s) => s.isWarmUp);
  const working = result.sets.filter((s) => !s.isWarmUp);
  const doneCount = working.filter((s) => s.completed).length;
  const finished = exerciseFinished(result);
  const straightFrom = pairedRounds != null && working.length > pairedRounds ? pairedRounds : null;

  const withSets = (sets: SetResult[]): ExerciseResult => {
    const workingSets = sets.filter((s) => !s.isWarmUp);
    return {
      ...result,
      sets,
      // An owed drop keeps the exercise open, so nothing collapses the card under it.
      completed: workingSets.length > 0 && workingSets.every(segmentFinished),
    };
  };

  const updateSet = (index: number, next: SetResult) => {
    onChange(withSets(result.sets.map((s, i) => (i === index ? next : s))));
  };

  const loadType = def?.loadType ?? 'bodyweight';
  const increment = prescription.weightIncrement;
  const { rampPlan, dropSet } = prescription;
  const rampBase = rampPlan ? rampBaseWeight(result, previous) : null;

  /** The prescribed ramp step as a set hint: planned reps and the ≈ weight. */
  const rampHint = (index: number): SetResult | null => {
    const step = rampPlan?.[index];
    const last = setHint(previous, index, true);
    if (!step) return last;
    const weight = rampStepWeight(step, rampBase, increment);
    return {
      ...(last ?? ramp[index]!),
      reps: step.reps ?? last?.reps ?? null,
      weight: weight ?? last?.weight ?? null,
      completed: true,
    };
  };

  const completeSet = (set: SetResult): SetResult => {
    if (set.completed) return set;
    const hint = set.isWarmUp
      ? rampHint(ramp.indexOf(set))
      : setHint(previous, working.indexOf(set), false);
    return {
      ...acceptSetHints(set, hint, prescription.entryStyle, loadType, effort),
      completed: true,
    };
  };

  /**
   * A just-completed working set that this week's prescription extends with a drop
   * gets its blank drop segment(s), prefilled at the reduced weight. `drops: []`
   * means the user skipped it, so a re-tick never brings it back uninvited.
   */
  const attachDrop = (set: SetResult, workingIndex: number): SetResult =>
    dropSet && dropApplies(prescription, workingIndex) && set.drops === undefined
      ? { ...set, drops: newDrops(set.weight, dropSet, increment) }
      : set;

  /** The working segment is over: walk the superset and start the rest it earns. */
  const segmentDone = (next: ExerciseResult, workingIndex: number, typed: SetResult) => {
    onSetToggled?.(true);
    // `restSeconds === 0` is the program's way of saying "go straight to the next
    // slot"; the superset hint takes the place of the timer there.
    const seconds = restAfter
      ? restAfter(next)
      : straightFrom != null && workingIndex >= straightFrom && straightRestSeconds != null
        ? straightRestSeconds
        : prescription.restSeconds;
    if (seconds > 0) onRest(seconds);
    if (typed.id && asksAfterSet(prescription, loadType, typed)) onSetLogged?.(typed.id);
  };

  /** `held` carries the seconds the hold timer measured, per side. */
  const toggleSet = (index: number, held?: number[]) => {
    const current = result.sets[index];
    if (!current) return;
    const completed = !current.completed;
    const workingIndex = working.indexOf(current);
    let updated = completed ? completeSet(current) : { ...current, completed: false };
    if (completed && held) updated = withHeldSeconds(updated, held);
    if (completed && !current.isWarmUp) updated = attachDrop(updated, workingIndex);
    const sets = result.sets.map((s, i) => (i === index ? updated : s));
    const next = withSets(sets);
    onChange(next);
    if (current.isWarmUp) {
      // Ramp sets are plate changes, not working efforts: no timer between them and
      // no cue to move to the next superset slot. Only the LAST one starts the short
      // rest before working set 1.
      const seconds = completed ? rampRestAfter(prescription, sets) : 0;
      if (seconds > 0) onRest(seconds);
      return;
    }
    if (!completed) {
      onSetToggled?.(false);
      return;
    }
    // A drop follows with no rest at all: the drop row is the next thing to do.
    if (hasPendingDrop(updated)) return;
    segmentDone(next, workingIndex, held ? withHeldSeconds(current, held) : current);
  };

  const updateDrops = (index: number, drops: DropResult[], finishedNow: boolean) => {
    const parent = result.sets[index];
    if (!parent) return;
    const sets = result.sets.map((s, i) => (i === index ? { ...parent, drops } : s));
    const next = withSets(sets);
    onChange(next);
    const before = segmentFinished(parent);
    const after = segmentFinished(sets[index]!);
    if (!finishedNow || before === after) return;
    if (after) segmentDone(next, working.indexOf(parent), { ...parent, drops });
    else onSetToggled?.(false);
  };

  const timedStyle =
    prescription.entryStyle === 'time' || prescription.entryStyle === 'timePerSide';
  const nextOpen = working.findIndex((s) => !s.completed);
  // The set can be logged on the watch while its timer runs here.
  const timedSet = timing != null ? result.sets[timing] : undefined;

  const markComplete = () => {
    // Only the working sets — a skipped ramp set must not read as "done".
    onChange(
      withSets(
        result.sets.map((s) =>
          s.isWarmUp || s.completed ? s : attachDrop(completeSet(s), working.indexOf(s)),
        ),
      ),
    );
  };

  /** Prefills THIS session's open sets. Never touches the session it was derived from. */
  const applyProgression = () => {
    if (!verdict) return;
    const sets = result.sets.map((s) => {
      if (s.isWarmUp || s.completed) return s;
      if (verdict.suggestedWeight != null) return { ...s, weight: verdict.suggestedWeight };
      if (verdict.suggestedBand != null) return { ...s, band: verdict.suggestedBand };
      return s;
    });
    onChange({ ...result, sets });
  };

  const currentBand =
    working.find((s) => !s.completed)?.band ??
    working[working.length - 1]?.band ??
    prescription.recommendedBand ??
    null;

  const setBand = (band: BandResistance) => {
    // Completed sets keep the band they were actually performed with.
    onChange({
      ...result,
      sets: result.sets.map((s) => (s.completed ? s : { ...s, band })),
    });
  };

  return (
    <div
      className={`exercise-card ${isCurrent ? 'current' : ''} ${finished ? 'done' : ''}`}
      id={`ex-${prescription.id}`}
    >
      <button className="exercise-head" onClick={onToggleExpand} aria-expanded={expanded}>
        {expanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="name">
            {prescription.slot && <span className="slot-badge">{prescription.slot}</span>}
            {exerciseName(activeId)}
            {result.substitutionExerciseId && <span className="muted tiny"> (substituted)</span>}
          </div>
          <div className="muted tiny">
            {result.plannedSets} × {result.plannedReps}
            {ramp.length > 0 ? ` · +${ramp.length} ramp` : ''}
            {def?.isNewMovement ? ' · new movement' : ''}
          </div>
        </div>
        {result.skippedReason ? (
          <span className="pill">Skipped</span>
        ) : finished ? (
          <span className="pill green">
            <Check size={12} /> Done
          </span>
        ) : (
          <span className="pill">
            {doneCount}/{working.length}
          </span>
        )}
      </button>

      {/* Interval walking (Phase 4): its own timer + log replaces the set rows. It
          stays mounted while collapsed so transitions, alerts and the log keep running. */}
      {isIntervalWalk(prescription) && (
        <div className="exercise-body" hidden={!expanded}>
          {prescription.notes && <p className="muted tiny">{prescription.notes}</p>}
          <IntervalWalkCard
            prescription={prescription}
            result={result}
            weightUnit={weightUnit}
            onChange={onChange}
            onFinished={() => onSetToggled?.(true)}
          />
          <div className="exercise-actions">
            <button
              className={`btn small ghost icon options-btn ${optionsSet ? 'has-values' : ''}`}
              aria-label="More options — history, technique, pain, form, notes"
              onClick={() => setOptionsOpen(true)}
            >
              <Plus size={16} />
            </button>
          </div>
          <ExerciseOptionsSheet
            open={optionsOpen}
            onClose={() => setOptionsOpen(false)}
            prescription={prescription}
            result={result}
            history={history}
            weightUnit={weightUnit}
            bandLabels={bandLabels}
            onChange={onChange}
          />
        </div>
      )}

      {timing != null && timedSet && !timedSet.completed && (
        <HoldTimerSheet
          key={timing}
          title={exerciseName(activeId)}
          target={{ low: prescription.durationSecondsLow, high: prescription.durationSecondsHigh }}
          sides={prescription.entryStyle === 'timePerSide' ? 2 : 1}
          onDone={(held) => {
            setTiming(null);
            toggleSet(timing, held);
          }}
          onClose={() => setTiming(null)}
        />
      )}

      {expanded && !isIntervalWalk(prescription) && (
        <div className="exercise-body">
          <HistoryLine
            prescription={prescription}
            last={lastSnapshot}
            weightUnit={weightUnit}
            bandLabels={bandLabels}
          />

          {previous && (
            <p className="muted tiny">
              Empty weight and rep fields use the shown hints when you complete a set.
            </p>
          )}

          {verdict && (
            <ProgressionBanner
              verdict={verdict}
              weightUnit={weightUnit}
              bandLabels={bandLabels}
              onApply={applyProgression}
            />
          )}

          {prescription.notes && <p className="muted tiny">{prescription.notes}</p>}
          {prescription.tempo && (
            <p className="muted tiny">
              <strong>Tempo:</strong> {prescription.tempo}
            </p>
          )}

          {prescription.progressionType === 'bandAssist' && (
            <BandPicker value={currentBand} bandLabels={bandLabels} onChange={setBand} />
          )}

          {ramp.length > 0 && (
            <div className="ramp-block">
              <div className="ramp-label muted tiny">
                Ramp — not counted
                {prescription.rampRestSeconds
                  ? ` · ${prescription.rampRestSeconds} s rest after the last`
                  : ''}
              </div>
              {ramp.map((set, i) => {
                const step = rampPlan?.[i];
                return (
                  <div key={`ramp-${set.setNumber}`}>
                    {step?.note && <p className="muted tiny ramp-note">{step.note}</p>}
                    <SetRow
                      set={set}
                      entryStyle={prescription.entryStyle}
                      weightLabel={weightUnit}
                      loadType={loadType}
                      effort={effort}
                      showLabels={i === 0}
                      label={`R${i + 1}`}
                      labelFull={`Ramp ${i + 1}`}
                      caption={
                        step
                          ? rampStepLabel(
                              step,
                              rampStepWeight(step, rampBase, increment),
                              weightUnit,
                            )
                          : null
                      }
                      hint={rampHint(i)}
                      hintLabel={step ? 'planned' : undefined}
                      muted
                      onChange={(next) => updateSet(result.sets.indexOf(set), next)}
                      onToggle={() => toggleSet(result.sets.indexOf(set))}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {working.map((set, i) => (
            <div key={set.setNumber}>
              {straightFrom != null && i === straightFrom && (
                <div className="straight-divider">
                  Remaining {working.length - straightFrom} sets — straight sets
                </div>
              )}
              <SetRow
                set={set}
                entryStyle={prescription.entryStyle}
                weightLabel={weightUnit}
                loadType={loadType}
                effort={effort}
                showLabels={i === 0 && ramp.length === 0}
                label={`${i + 1}`}
                labelFull={`${i + 1} of ${working.length}`}
                hint={setHint(previous, i)}
                onChange={(next) => updateSet(result.sets.indexOf(set), next)}
                onToggle={() => toggleSet(result.sets.indexOf(set))}
              />
              {timedStyle && i === nextOpen && (
                <button
                  className="btn small primary hold-start"
                  onClick={() => {
                    primeAlertAudio();
                    setTiming(result.sets.indexOf(set));
                  }}
                >
                  <Timer size={14} /> Time set {i + 1}
                  {prescription.entryStyle === 'timePerSide' ? ' · both sides' : ''}
                </button>
              )}
              {dropSet && dropApplies(prescription, i) && (
                <DropRows
                  set={set}
                  setLabel={`${i + 1}`}
                  dropSet={dropSet}
                  weightUnit={weightUnit}
                  loadType={loadType}
                  onDrops={(drops, finishedNow) =>
                    updateDrops(result.sets.indexOf(set), drops, finishedNow)
                  }
                  suggestedWeight={dropWeight(set.weight, dropSet, increment)}
                  onToggle={(k) =>
                    updateDrops(
                      result.sets.indexOf(set),
                      completeDrop(
                        // A drop owed from a watch-logged set arrives without a weight.
                        (set.drops ?? []).map((d, j) =>
                          j === 0 && d.weight == null && !d.completed
                            ? { ...d, weight: dropWeight(set.weight, dropSet, increment) }
                            : d,
                        ),
                        k,
                        dropSet,
                        increment,
                      ),
                      true,
                    )
                  }
                  onRestore={() =>
                    updateDrops(
                      result.sets.indexOf(set),
                      newDrops(set.weight, dropSet, increment),
                      true,
                    )
                  }
                />
              )}
            </div>
          ))}

          {nextHint && (
            <div className="next-hint">
              <ArrowRight size={14} /> Next: {nextHint}
            </div>
          )}

          {/*
            One line, because everything here competes with the set inputs for the
            only screen space that matters mid-set. Technique, pain, form, notes and
            skipping live behind the + sheet.
          */}
          <div className="exercise-actions">
            {prescription.restSeconds > 0 && (
              <button className="btn small" onClick={() => onRest(prescription.restSeconds)}>
                <Timer size={14} /> Rest {prescription.restSeconds}s
              </button>
            )}
            <button className="btn small" onClick={markComplete} disabled={finished}>
              <Check size={14} /> Complete all
            </button>
            <button
              className={`btn small ghost icon options-btn ${optionsSet ? 'has-values' : ''}`}
              aria-label="More options — history, technique, pain, form, notes"
              onClick={() => setOptionsOpen(true)}
            >
              <Plus size={16} />
            </button>
          </div>

          {painFlag && (
            <div className="banner danger">
              <div className="row tight">
                <AlertTriangle size={15} />
                <strong>Pain at {result.painDuring}/10</strong>
              </div>
              Stop this exercise and switch to a substitution from the + menu. This app does not
              diagnose the cause.
            </div>
          )}

          <ExerciseOptionsSheet
            open={optionsOpen}
            onClose={() => setOptionsOpen(false)}
            prescription={prescription}
            result={result}
            history={history}
            weightUnit={weightUnit}
            bandLabels={bandLabels}
            onChange={onChange}
          />
        </div>
      )}
    </div>
  );
}

/**
 * The drop segment of one working set. Before the set is done it is a one-line
 * preview; once the set is ticked the row(s) appear right under it with no rest in
 * between, and the rest timer waits for the drop to be ticked or skipped.
 */
function DropRows({
  set,
  setLabel,
  dropSet,
  weightUnit,
  loadType,
  onDrops,
  onToggle,
  onRestore,
  suggestedWeight = null,
}: {
  set: SetResult;
  setLabel: string;
  /** Reduced weight from the working set, shown when the drop row has none yet. */
  suggestedWeight?: number | null;
  dropSet: NonNullable<ExercisePrescription['dropSet']>;
  weightUnit: string;
  loadType: LoadType;
  /** `finishedNow` marks an edit that can finish the segment (a skip), so rest may start. */
  onDrops: (drops: DropResult[], finishedNow: boolean) => void;
  onToggle: (k: number) => void;
  onRestore: () => void;
}) {
  const target = `${dropRepsLabel(dropSet)} reps @ RIR ${dropSet.targetRir}`;
  if (set.drops === undefined) {
    return (
      <div className="drop-preview muted tiny">
        Then drop −{dropSet.reductionPercent}% · {target} · no rest before it
      </div>
    );
  }
  if (set.drops.length === 0) {
    return (
      <div className="drop-preview muted tiny">
        Drop skipped ·{' '}
        <button type="button" className="btn small ghost" onClick={onRestore}>
          Undo
        </button>
      </div>
    );
  }
  const drops = set.drops;
  const pending = hasPendingDrop(set);
  return (
    <div className={`drop-block ${pending ? 'pending' : ''}`}>
      <div className="drop-label tiny">
        {pending ? 'Drop now — no rest' : 'Drop set'} · −{dropSet.reductionPercent}% · {target}
      </div>
      {drops.map((drop, k) => (
        <SetRow
          key={k}
          set={dropAsSet(set, drop)}
          entryStyle="reps"
          weightLabel={weightUnit}
          loadType={loadType}
          effort="rir"
          showLabels={false}
          label="↓"
          labelFull={`${setLabel} drop${drops.length > 1 ? ` ${k + 1}` : ''}`}
          caption={
            k === 0 && pending
              ? dropLine(drop.weight ?? suggestedWeight, dropSet, weightUnit)
              : null
          }
          className="drop"
          onChange={(next) =>
            onDrops(
              drops.map((d, i) =>
                i === k ? { ...d, weight: next.weight, reps: next.reps, rir: next.rir } : d,
              ),
              false,
            )
          }
          onToggle={() => onToggle(k)}
        />
      ))}
      {pending && (
        <button type="button" className="btn small ghost" onClick={() => onDrops([], true)}>
          Skip drop
        </button>
      )}
    </div>
  );
}

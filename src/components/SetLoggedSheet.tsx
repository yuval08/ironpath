import { Minus, Plus, Timer } from 'lucide-react';
import { exerciseName, getExercise } from '@/data/exercises';
import { formatClock } from '@/utils/intervalTimer';
import { effortFor, withSideDuration } from '@/utils/gymExecution';
import type { EffortField } from '@/utils/gymExecution';
import { performedExerciseId } from '@/utils/stats';
import type {
  DropResult,
  EntryStyle,
  ExercisePrescription,
  ExerciseResult,
  LoadType,
  SetResult,
} from '@/types';
import { applyField, fieldsFor } from './SetRow';
import { Sheet } from './Sheet';

const EFFORT_CHOICES: Record<EffortField, number[]> = {
  rir: [0, 1, 2, 3, 4, 5],
  rpe: [5, 6, 7, 8, 9, 10],
};

/** The inputs of a set that say how much was done: reps, seconds or metres, per side if needed. */
function measuredFields(entryStyle: EntryStyle, loadType: LoadType, effort: EffortField) {
  const fields = fieldsFor(entryStyle, '', loadType, effort);
  // Without an effort column (a treadmill row) there is nothing to ask after the tick.
  if (!fields.some((f) => f.key === effort)) return [];
  return fields.filter((f) => f.key !== 'weight' && f.key !== 'rpe' && f.key !== 'rir');
}

/**
 * Whether ticking a set should ask for reps and effort. `typed` is the set as the user left
 * it, before last time's hints were accepted: someone who filled the row in is not asked again.
 */
export function asksAfterSet(
  prescription: ExercisePrescription,
  loadType: LoadType,
  typed: SetResult,
): boolean {
  const effort = effortFor(prescription);
  const measured = measuredFields(prescription.entryStyle, loadType, effort);
  if (!measured.length) return false;
  return (
    typed[effort] == null ||
    measured.some((f) => typed[f.key] == null) ||
    !!typed.drops?.some((drop) => drop.reps == null || drop.rir == null)
  );
}

/**
 * Opens after a set is ticked: the set is already saved and the rest is running, this only
 * corrects the reps and adds the effort. Every change is saved at once, so closing it in any
 * way loses nothing.
 */
export function SetLoggedSheet({
  prescription,
  result,
  setId,
  weightUnit,
  restRemaining,
  onChange,
  onClose,
}: {
  prescription: ExercisePrescription;
  result: ExerciseResult;
  setId: string;
  weightUnit: string;
  restRemaining: number | null;
  onChange: (update: (set: SetResult) => SetResult) => void;
  onClose: () => void;
}) {
  const working = result.sets.filter((s) => !s.isWarmUp);
  const index = working.findIndex((s) => s.id === setId);
  const set = working[index];
  // Un-ticked or removed meanwhile (the watch can undo it): nothing left to ask about.
  if (!set?.completed) return null;

  const exerciseId = performedExerciseId(result);
  const effort = effortFor(prescription);
  const loadType = getExercise(exerciseId)?.loadType ?? 'bodyweight';
  const { targetRirLow: low, targetRirHigh: high } = prescription;
  const targetRir =
    effort === 'rir' && (low ?? high) != null
      ? [...new Set([low, high].filter((v) => v != null))].join('–')
      : null;
  const changeDrop = (k: number, patch: Partial<DropResult>) =>
    onChange((s) => ({ ...s, drops: s.drops?.map((d, i) => (i === k ? { ...d, ...patch } : d)) }));

  return (
    <Sheet open title={`${exerciseName(exerciseId)} · set ${index + 1}`} onClose={onClose}>
      <div className="set-logged">
        <div className="row tight">
          <span className="pill green">
            Logged{set.weight != null ? ` · ${set.weight} ${weightUnit}` : ''}
          </span>
          {restRemaining != null && (
            <span className="pill accent" role="timer" aria-label="Rest left">
              <Timer size={12} /> Rest {formatClock(restRemaining)}
            </span>
          )}
        </div>

        <div className="stepper-row">
          {measuredFields(prescription.entryStyle, loadType, effort).map(({ key, label }) => {
            const seconds = key.startsWith('duration');
            return (
              <Stepper
                key={key}
                label={label}
                value={(set[key] as number | null | undefined) ?? null}
                step={key === 'distanceMeters' || seconds ? 5 : 1}
                start={seconds ? prescription.durationSecondsLow : prescription.repsLow}
                onChange={(value) =>
                  // Timed sides were measured one by one: changing the left keeps the right.
                  onChange((s) =>
                    seconds ? withSideDuration({ ...s, [key]: value }) : applyField(s, key, value),
                  )
                }
              />
            );
          })}
        </div>
        <EffortPicker
          effort={effort}
          name={effort.toUpperCase()}
          target={targetRir}
          value={set[effort]}
          onChange={(value) => onChange((s) => ({ ...s, [effort]: value }))}
        />

        {set.drops?.map((drop, k) => (
          <div key={k} className="set-logged-drop">
            <strong>
              Drop{set.drops!.length > 1 ? ` ${k + 1}` : ''}
              {drop.weight != null ? ` · ${drop.weight} ${weightUnit}` : ''}
            </strong>
            <Stepper
              label="Drop reps"
              value={drop.reps}
              step={1}
              start={prescription.dropSet?.repsLow}
              onChange={(reps) => changeDrop(k, { reps })}
            />
            <EffortPicker
              effort="rir"
              name="Drop RIR"
              target={prescription.dropSet ? String(prescription.dropSet.targetRir) : null}
              value={drop.rir}
              onChange={(rir) => changeDrop(k, { rir })}
            />
          </div>
        ))}

        <button className="btn primary block" onClick={onClose}>
          Done
        </button>
      </div>
    </Sheet>
  );
}

function Stepper({
  label,
  value,
  step,
  start,
  onChange,
}: {
  label: string;
  value: number | null;
  step: number;
  /** Where an empty value begins: the low end of the target. */
  start?: number | null;
  onChange: (value: number | null) => void;
}) {
  const nudge = (by: number) =>
    onChange(value == null ? (start ?? Math.max(0, by)) : Math.max(0, value + by));
  return (
    <div className="stepper" role="group" aria-label={label}>
      <span className="muted tiny">{label}</span>
      <div className="stepper-controls">
        <button
          type="button"
          className="btn icon"
          aria-label={`${label} less`}
          onClick={() => nudge(-step)}
        >
          <Minus size={18} />
        </button>
        <input
          type="number"
          inputMode="numeric"
          min={0}
          aria-label={label}
          value={value ?? ''}
          placeholder={start != null ? String(start) : '–'}
          onChange={(e) => {
            const typed = e.target.value === '' ? null : Number(e.target.value);
            if (typed == null || (Number.isFinite(typed) && typed >= 0)) onChange(typed);
          }}
        />
        <button
          type="button"
          className="btn icon"
          aria-label={`${label} more`}
          onClick={() => nudge(step)}
        >
          <Plus size={18} />
        </button>
      </div>
    </div>
  );
}

function EffortPicker({
  effort,
  name,
  target,
  value,
  onChange,
}: {
  effort: EffortField;
  name: string;
  target: string | null;
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  return (
    <div className="effort-picker" role="group" aria-label={name}>
      <span className="muted tiny">
        {effort === 'rir' ? `${name} · reps you had left` : name}
        {target != null ? ` · target ${target}` : ''}
      </span>
      <div className="effort-choices">
        {EFFORT_CHOICES[effort].map((choice) => {
          const open = effort === 'rir' && choice === 5;
          const on = open ? value != null && value >= 5 : value === choice;
          return (
            <button
              key={choice}
              type="button"
              className={`btn ${on ? 'primary' : ''}`}
              aria-label={`${name} ${choice}${open ? ' or more' : ''}`}
              aria-pressed={on}
              onClick={() => onChange(on ? null : choice)}
            >
              {choice}
              {open ? '+' : ''}
            </button>
          );
        })}
      </div>
    </div>
  );
}

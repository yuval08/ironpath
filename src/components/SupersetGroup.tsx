import { useState } from 'react';
import { exerciseName } from '@/data/exercises';
import { finishedWorkingSets } from '@/utils/gymExecution';
import { ExerciseCard } from './ExerciseCard';
import type {
  BandLabels,
  PerformanceSnapshot,
  ProgressionVerdict,
} from '@/utils/doubleProgression';
import type { ExercisePrescription, ExerciseResult } from '@/types';

export interface SupersetMember {
  prescription: ExercisePrescription;
  result: ExerciseResult;
  /** The last time this exercise was logged — drives the set placeholders. */
  previous: ExerciseResult | null;
  /** Recent performances, newest first, for the history sheet. */
  history: PerformanceSnapshot[];
  lastSnapshot: PerformanceSnapshot | null;
  verdict: ProgressionVerdict | null;
}

/**
 * The block's own name — "Superset A", or "Finisher — Abs + Biceps" — so a named
 * pairing is not reduced to a letter. Falls back to the slot letter only when a
 * block carries no label.
 */
function groupTitle(members: SupersetMember[]): string {
  const label = members[0]?.prescription.blockLabel;
  if (label) return label;
  const slot = members.find((m) => m.prescription.slot)?.prescription.slot;
  return slot ? `Superset ${slot.slice(0, 1)}` : 'Superset';
}

function memberLabel(member: SupersetMember): string {
  const name = exerciseName(member.result.substitutionExerciseId ?? member.result.exerciseId);
  return member.prescription.slot ? `${member.prescription.slot} · ${name}` : name;
}

/**
 * One performed superset. The rest timer belongs to the group, not to a member:
 * the program encodes that by giving every member but the last `restSeconds: 0`,
 * so a non-final set shows the "next slot" hint where the timer would have been.
 */
export function SupersetGroup({
  members,
  weightUnit,
  bandLabels,
  expandedId,
  currentId,
  onToggleExpand,
  onFocus,
  autoAdvance = true,
  onChange,
  onRest,
  onSetLogged,
}: {
  members: SupersetMember[];
  weightUnit: string;
  bandLabels?: BandLabels;
  expandedId: string | null;
  currentId: string | null;
  onToggleExpand: (prescriptionId: string) => void;
  /** Opens one card and scrolls it into view — how a superset walks A1 -> A2. */
  onFocus?: (prescriptionId: string) => void;
  autoAdvance?: boolean;
  onChange: (next: ExerciseResult) => void;
  onRest: (seconds: number) => void;
  onSetLogged?: (prescriptionId: string, setId: string) => void;
}) {
  // Which member last logged a set; drives the inline "next slot" hint.
  const [hintFor, setHintFor] = useState<string | null>(null);

  /**
   * The next slot to stand at after logging a set on `index`: the following member
   * that still owes a working set, wrapping around for the next round. Wrapping is
   * what makes A1 -> A2 -> A1 work, and skipping finished members is what keeps an
   * uneven pairing (3 pull-up rounds against 5 press sets) from sending the user
   * back to an exercise they have already finished.
   */
  const advanceTarget = (index: number): string | null => {
    for (let step = 1; step <= members.length; step += 1) {
      const candidate = members[(index + step) % members.length];
      if (!candidate) continue;
      const owes = candidate.result.sets.some((s) => !s.isWarmUp && !s.completed);
      if (owes && !candidate.result.skippedReason) return candidate.prescription.id;
    }
    return null;
  };

  const last = members[members.length - 1];
  const groupRest = last?.prescription.restSeconds ?? 0;
  // Members can be prescribed different set counts (3 pull-up rounds against 5
  // press sets); only the rounds they share are actually performed paired.
  const pairedRounds = Math.min(...members.map((m) => m.prescription.sets));
  const restLabel =
    groupRest > 0
      ? ` · rest ${groupRest} s after ${members.length === 2 ? 'both' : `all ${members.length}`}`
      : '';

  /**
   * Group rest belongs to the end of a ROUND, not to a slot: it starts once every
   * member that has a set in this round has finished it (drop included). A member
   * with fewer sets drops out of the later rounds, so the longer member's extra
   * sets each rest on their own; mid-round there is no timer at all, only the
   * transition to the next slot.
   */
  const restAfter = (index: number, next: ExerciseResult): number => {
    const round = finishedWorkingSets(next);
    if (round === 0) return 0;
    const roundDone = members.every((member, i) => {
      if (i === index || member.result.skippedReason) return true;
      const sets = member.result.sets.filter((s) => !s.isWarmUp).length;
      return sets < round || finishedWorkingSets(member.result) >= round;
    });
    return roundDone ? groupRest : 0;
  };

  return (
    <div className="superset">
      <div className="block-head">
        {groupTitle(members)}
        {restLabel}
      </div>
      <div className="superset-group">
        {members.map((member, index) => {
          const next = members[index + 1];
          return (
            <ExerciseCard
              key={member.prescription.id}
              prescription={member.prescription}
              result={member.result}
              weightUnit={weightUnit}
              bandLabels={bandLabels}
              lastSnapshot={member.lastSnapshot}
              previous={member.previous}
              history={member.history}
              verdict={member.verdict}
              isCurrent={currentId === member.prescription.id}
              expanded={expandedId === member.prescription.id}
              pairedRounds={pairedRounds}
              straightRestSeconds={groupRest}
              nextHint={next && hintFor === member.prescription.id ? memberLabel(next) : null}
              onSetToggled={(completed) => {
                if (completed && autoAdvance) {
                  const target = advanceTarget(index);
                  // Only move if there is somewhere else to go — advancing onto the
                  // card the user already stands on would just scroll under them.
                  if (target && target !== member.prescription.id) {
                    onFocus?.(target);
                    return;
                  }
                }
                // The written hint only earns its space when the app is NOT going to
                // walk the user across itself: it lives inside this card's body, so
                // an auto-advance would collapse it out of sight the moment it appeared.
                setHintFor(completed && next && !autoAdvance ? member.prescription.id : null);
              }}
              restAfter={(next) => restAfter(index, next)}
              onToggleExpand={() => onToggleExpand(member.prescription.id)}
              onChange={onChange}
              onRest={onRest}
              onSetLogged={(setId) => onSetLogged?.(member.prescription.id, setId)}
            />
          );
        })}
      </div>
    </div>
  );
}

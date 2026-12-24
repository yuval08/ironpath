import type { SetResult } from '@/types';
import { withSideDuration } from './gymExecution';

/**
 * A timed hold (plank, carry, hang): get ready → hold → for two sides, switch → hold →
 * done. Pure and derived from timestamps, so a late tick or a suspended page never
 * stretches the hold. The watch mirrors this in state/HoldTimer.kt.
 */

export const HOLD_PREPARE_MS = 5000;

export type HoldPhase = 'ready' | 'hold' | 'switch' | 'done';
export type HoldCue = 'start' | 'low' | 'end';

export interface HoldTimer {
  /** Target range in seconds; the hold ends by itself at the top, or counts up without one. */
  low: number | null;
  high: number | null;
  sides: 1 | 2;
  phase: HoldPhase;
  phaseStarted: number;
  /** Seconds held per finished side, left first. */
  held: number[];
}

export function startHold(
  target: { low?: number | null; high?: number | null },
  sides: 1 | 2,
  now: number,
): HoldTimer {
  return {
    low: target.low ?? null,
    high: target.high ?? target.low ?? null,
    sides,
    phase: 'ready',
    phaseStarted: now,
    held: [],
  };
}

/** How long the current phase lasts; null for a hold without a target. */
function phaseLength(timer: HoldTimer): number | null {
  if (timer.phase === 'ready' || timer.phase === 'switch') return HOLD_PREPARE_MS;
  return timer.phase === 'hold' && timer.high != null ? timer.high * 1000 : null;
}

export const holdElapsedMs = (timer: HoldTimer, now: number) =>
  Math.max(0, now - timer.phaseStarted);

export function holdRemainingMs(timer: HoldTimer, now: number): number | null {
  const length = phaseLength(timer);
  return length == null ? null : Math.max(0, length - holdElapsedMs(timer, now));
}

/** The side being held, or the one coming up; null when the exercise has no sides. */
export function holdSide(timer: HoldTimer): 'Left' | 'Right' | null {
  if (timer.sides < 2) return null;
  return timer.held.length === 0 ? 'Left' : 'Right';
}

/** The bottom of the target range is reached but the hold goes on. */
export function pastLow(timer: HoldTimer, now: number): boolean {
  const { low, high, phase } = timer;
  if (phase !== 'hold' || low == null || high == null || low >= high) return false;
  return holdElapsedMs(timer, now) >= low * 1000;
}

function record(timer: HoldTimer, seconds: number, at: number): HoldTimer {
  const held = [...timer.held, seconds];
  const phase = held.length < timer.sides ? 'switch' : 'done';
  return { ...timer, held, phase, phaseStarted: at };
}

/** Runs every phase change due by `now`, each at its own time. Same object when none is. */
export function advanceHold(timer: HoldTimer, now: number): HoldTimer {
  let next = timer;
  for (;;) {
    const length = phaseLength(next);
    if (length == null || now < next.phaseStarted + length) return next;
    const end = next.phaseStarted + length;
    next =
      next.phase === 'hold'
        ? record(next, next.high!, end)
        : { ...next, phase: 'hold', phaseStarted: end };
  }
}

/** The main button: ends this side with the seconds really held, or skips the countdown. */
export function tapHold(timer: HoldTimer, now: number): HoldTimer {
  const next = advanceHold(timer, now);
  if (next.phase === 'done') return next;
  if (next.phase === 'hold')
    return record(next, Math.max(1, Math.round(holdElapsedMs(next, now) / 1000)), now);
  return { ...next, phase: 'hold', phaseStarted: now };
}

/** The cue to play when `timer`, last seen at `before`, has become `next` at `now`. */
export function holdCue(
  timer: HoldTimer,
  before: number,
  next: HoldTimer,
  now: number,
): HoldCue | null {
  if (next.phase === 'switch' || next.phase === 'done')
    return next.phase === timer.phase ? null : 'end';
  if (next.phase === 'hold' && (timer.phase !== 'hold' || next.held.length !== timer.held.length))
    return 'start';
  return !pastLow(timer, before) && pastLow(next, now) ? 'low' : null;
}

/** The set with the timed seconds written in: one duration, or left and right. */
export function withHeldSeconds(set: SetResult, held: number[]): SetResult {
  if (held.length < 2) return { ...set, durationSeconds: held[0] ?? null };
  return withSideDuration({ ...set, durationLeft: held[0]!, durationRight: held[1]! });
}

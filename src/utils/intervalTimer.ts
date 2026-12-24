import { intervalTotalSeconds } from '@/data/programs/timing';
import type { IntervalLogEntry, IntervalPlan, IntervalSegmentKind, WorkoutSession } from '@/types';

/**
 * A wall-clock interval schedule (Japanese interval walking). Nothing here counts
 * ticks: the state at any moment is derived from the persisted `intervalLog`, a list
 * of active spans with ISO timestamps. A pause closes the open span; resuming opens a
 * new one, so the log survives reloads and backgrounding exactly like the rest timer.
 */

export interface IntervalStep {
  kind: IntervalSegmentKind;
  /** 0 for warm-up/cool-down; 1..cycles for work/recover. */
  index: number;
  cycles: number;
  seconds: number;
  /** Offset from the start of the session, in active seconds. */
  startOffset: number;
  /** The plan's own label, e.g. "Fast walk". */
  label: string;
  rpeLow: number | null;
  rpeHigh: number | null;
  /** Display title: "Warm-up", "Slow 2 of 5", "Fast 2 of 5", "Cool-down". */
  title: string;
}

export type IntervalStatus = 'idle' | 'running' | 'paused' | 'done';

export interface IntervalState {
  status: IntervalStatus;
  /** Active (unpaused) time performed, capped at the session total. */
  elapsedMs: number;
  totalSeconds: number;
  /** Null once done. */
  current: IntervalStep | null;
  currentIndex: number;
  /** Whole seconds left in the current segment (rounded up). */
  segmentRemaining: number;
  /** Whole seconds left in the whole session (rounded up). */
  totalRemaining: number;
  /** Null on the last segment and once done. */
  next: IntervalStep | null;
  /** When the session was first started; null before Start. */
  startedAt: string | null;
}

export interface IntervalTransition {
  /** Epoch ms at which the transition happens if the session keeps running. */
  at: number;
  from: IntervalStep;
  /** Null when the transition is the end of the session. */
  to: IntervalStep | null;
}

export function stepTitle(kind: IntervalSegmentKind, index: number, cycles: number): string {
  switch (kind) {
    case 'warmUp':
      return 'Warm-up';
    case 'coolDown':
      return 'Cool-down';
    case 'work':
      return `Fast ${index} of ${cycles}`;
    case 'recover':
      return `Slow ${index} of ${cycles}`;
  }
}

/** The segments in order; zero-length warm-up/cool-down are left out. */
export function intervalSteps(plan: IntervalPlan): IntervalStep[] {
  const steps: IntervalStep[] = [];
  let offset = 0;
  const push = (
    kind: IntervalSegmentKind,
    index: number,
    seconds: number,
    label: string,
    rpeLow: number | null,
    rpeHigh: number | null,
  ) => {
    if (seconds <= 0) return;
    steps.push({
      kind,
      index,
      cycles: plan.cycles,
      seconds,
      startOffset: offset,
      label,
      rpeLow,
      rpeHigh,
      title: stepTitle(kind, index, plan.cycles),
    });
    offset += seconds;
  };
  push('warmUp', 0, plan.warmUpSeconds, 'Comfortable walk', null, null);
  // Japanese interval walking: every cycle is slow first, then fast.
  for (let cycle = 1; cycle <= plan.cycles; cycle += 1) {
    push(
      'recover',
      cycle,
      plan.recover.seconds,
      plan.recover.label,
      plan.recover.rpeLow,
      plan.recover.rpeHigh,
    );
    push('work', cycle, plan.work.seconds, plan.work.label, plan.work.rpeLow, plan.work.rpeHigh);
  }
  push('coolDown', 0, plan.coolDownSeconds, 'Comfortable walk', null, null);
  return steps;
}

export function planTotalSeconds(plan: IntervalPlan): number {
  return intervalTotalSeconds({ intervals: plan });
}

interface Span {
  start: number;
  end: number | null;
}

function toMs(iso: string | null): number | null {
  if (iso == null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Contiguous entries (a segment boundary inside one run) merge back into one span. */
function spansOf(log: readonly IntervalLogEntry[]): Span[] {
  const spans: Span[] = [];
  for (const entry of log) {
    const start = toMs(entry.startedAt);
    if (start == null) continue;
    const end = toMs(entry.endedAt);
    const last = spans[spans.length - 1];
    if (last && last.end != null && last.end === start) {
      last.end = end;
      continue;
    }
    spans.push({ start, end: end == null ? null : Math.max(start, end) });
  }
  return spans;
}

function stepAtOffset(steps: IntervalStep[], offsetMs: number): number {
  const i = steps.findIndex((s) => offsetMs < (s.startOffset + s.seconds) * 1000);
  return i === -1 ? steps.length - 1 : i;
}

/** Active ms performed so far (uncapped). */
export function intervalElapsedMs(log: readonly IntervalLogEntry[], now: number): number {
  return spansOf(log).reduce((sum, s) => sum + Math.max(0, (s.end ?? now) - s.start), 0);
}

export function intervalState(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  now: number,
): IntervalState {
  const steps = intervalSteps(plan);
  const totalSeconds = planTotalSeconds(plan);
  const totalMs = totalSeconds * 1000;
  const spans = spansOf(log);
  const startedAt = log[0]?.startedAt ?? null;
  const elapsedMs = Math.min(totalMs, intervalElapsedMs(log, now));
  const open = spans.length > 0 && spans[spans.length - 1]!.end == null;
  const status: IntervalStatus =
    spans.length === 0
      ? 'idle'
      : elapsedMs >= totalMs || steps.length === 0
        ? 'done'
        : open
          ? 'running'
          : 'paused';
  if (status === 'done') {
    return {
      status,
      elapsedMs,
      totalSeconds,
      current: null,
      currentIndex: steps.length,
      segmentRemaining: 0,
      totalRemaining: 0,
      next: null,
      startedAt,
    };
  }
  const currentIndex = stepAtOffset(steps, elapsedMs);
  const current = steps[currentIndex]!;
  const stepEndMs = (current.startOffset + current.seconds) * 1000;
  return {
    status,
    elapsedMs,
    totalSeconds,
    current,
    currentIndex,
    segmentRemaining: Math.ceil((stepEndMs - elapsedMs) / 1000),
    totalRemaining: Math.ceil((totalMs - elapsedMs) / 1000),
    next: steps[currentIndex + 1] ?? null,
    startedAt,
  };
}

/**
 * Rewrites the log so each entry covers exactly one segment: spans are split at
 * segment boundaries, time past the end is dropped, and an open span that reached
 * the end is closed there. Idempotent.
 */
export function normalizeIntervalLog(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  now: number,
): IntervalLogEntry[] {
  const steps = intervalSteps(plan);
  const totalMs = planTotalSeconds(plan) * 1000;
  const out: IntervalLogEntry[] = [];
  if (steps.length === 0) return out;
  let offset = 0;
  for (const span of spansOf(log)) {
    if (offset >= totalMs) break;
    let start = span.start;
    const end = Math.max(start, span.end ?? now);
    for (;;) {
      const step = steps[stepAtOffset(steps, offset)]!;
      const stepLeft = (step.startOffset + step.seconds) * 1000 - offset;
      const spanLeft = end - start;
      if (spanLeft < stepLeft) {
        // An open run stays open; a closed one keeps its real end. Zero-length
        // closed fragments carry no information.
        if (span.end == null || spanLeft > 0)
          out.push({
            segment: step.kind,
            index: step.index,
            startedAt: new Date(start).toISOString(),
            endedAt: span.end == null ? null : new Date(end).toISOString(),
          });
        offset += spanLeft;
        break;
      }
      out.push({
        segment: step.kind,
        index: step.index,
        startedAt: new Date(start).toISOString(),
        endedAt: new Date(start + stepLeft).toISOString(),
      });
      start += stepLeft;
      offset += stepLeft;
      if (offset >= totalMs || (start >= end && span.end != null)) break;
    }
  }
  return out;
}

export function startIntervals(plan: IntervalPlan, now: number): IntervalLogEntry[] {
  return normalizeIntervalLog(
    plan,
    [{ segment: 'warmUp', index: 0, startedAt: new Date(now).toISOString(), endedAt: null }],
    now,
  );
}

/** Closes the open span at `now` (pause, or end early). No-op when nothing runs. */
export function pauseIntervals(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  now: number,
): IntervalLogEntry[] {
  const closed = log.map((e) =>
    e.endedAt == null
      ? { ...e, endedAt: new Date(Math.max(now, toMs(e.startedAt) ?? now)).toISOString() }
      : e,
  );
  return normalizeIntervalLog(plan, closed, now);
}

export function resumeIntervals(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  now: number,
): IntervalLogEntry[] {
  const state = intervalState(plan, log, now);
  if (state.status !== 'paused' || !state.current) return normalizeIntervalLog(plan, log, now);
  return normalizeIntervalLog(
    plan,
    [
      ...log,
      {
        segment: state.current.kind,
        index: state.current.index,
        startedAt: new Date(now).toISOString(),
        endedAt: null,
      },
    ],
    now,
  );
}

/** Every transition still ahead, assuming the session keeps running from `now`. */
export function upcomingTransitions(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  now: number,
): IntervalTransition[] {
  const state = intervalState(plan, log, now);
  if (state.status !== 'running') return [];
  const steps = intervalSteps(plan);
  const out: IntervalTransition[] = [];
  for (let i = state.currentIndex; i < steps.length; i += 1) {
    const from = steps[i]!;
    const endMs = (from.startOffset + from.seconds) * 1000;
    out.push({ at: now + (endMs - state.elapsedMs), from, to: steps[i + 1] ?? null });
  }
  return out;
}

export function rpeText(step: Pick<IntervalStep, 'rpeLow' | 'rpeHigh'>): string | null {
  const { rpeLow, rpeHigh } = step;
  if (rpeLow == null && rpeHigh == null) return null;
  if (rpeLow == null || rpeHigh == null || rpeLow === rpeHigh) return `RPE ${rpeLow ?? rpeHigh}`;
  return `RPE ${rpeLow}–${rpeHigh}`;
}

/** Notification copy for a transition. Walking only: the copy never says "run". */
export function transitionMessage(t: Pick<IntervalTransition, 'to'>): {
  title: string;
  body: string;
} {
  const { to } = t;
  if (!to)
    return { title: 'Interval walk complete', body: 'Nice work. Log your speed and distance.' };
  const rpe = rpeText(to);
  const detail = to.kind === 'coolDown' || to.kind === 'warmUp' ? 'Comfortable walk' : to.label;
  return {
    title: to.title,
    body: `${detail}${rpe ? ` · ${rpe}` : ''} · ${formatClock(to.seconds)}`,
  };
}

/** m:ss, or h:mm:ss past an hour. */
export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/**
 * Closes every interval span still open (`endedAt: null`) at `now` — a walk left running
 * when the workout is finished. Sessions without an open span are returned unchanged.
 */
export function closeOpenIntervalLogs<T extends WorkoutSession>(session: T, now: number): T {
  const open = (log?: IntervalLogEntry[]) => log?.some((e) => e.endedAt == null) ?? false;
  if (!session.results.some((r) => r.sets.some((s) => open(s.intervalLog)))) return session;
  return {
    ...session,
    results: session.results.map((result) => ({
      ...result,
      sets: result.sets.map((set) =>
        open(set.intervalLog)
          ? {
              ...set,
              intervalLog: set.intervalLog!.map((e) =>
                e.endedAt == null
                  ? {
                      ...e,
                      endedAt: new Date(
                        Math.max(now, Date.parse(e.startedAt) || now),
                      ).toISOString(),
                    }
                  : e,
              ),
            }
          : set,
      ),
    })),
  };
}

/** The walk clock as the watch receives it (protocol 4): null before Start. */
export interface IntervalClock {
  /** Active ms of closed spans. */
  activeMs: number;
  /** Start of the open span (epoch ms), null while paused or ended. */
  runningSinceWall: number | null;
}

export function intervalClock(log: readonly IntervalLogEntry[]): IntervalClock | null {
  if (log.length === 0) return null;
  const last = log[log.length - 1]!;
  const runningSinceWall = last.endedAt == null ? toMs(last.startedAt) : null;
  const closed = log.filter((e) => e.endedAt != null);
  return {
    activeMs: Math.max(0, Math.round(intervalElapsedMs(closed, 0))),
    runningSinceWall: runningSinceWall == null ? null : Math.max(0, Math.round(runningSinceWall)),
  };
}

/**
 * Applies a start/pause/resume tap from the other device (the watch) at its own time `atWall`,
 * clamped between the log's last span edge and `now`. Returns null when it changes nothing:
 * a start once started (the clock already here wins), a pause while not running, a resume while
 * not paused.
 */
export function applyIntervalTap(
  plan: IntervalPlan,
  log: readonly IntervalLogEntry[],
  action: 'start' | 'pause' | 'resume',
  atWall: number,
  now: number,
): IntervalLogEntry[] | null {
  const lastEdge = log.reduce(
    (edge, e) => Math.max(edge, toMs(e.endedAt ?? e.startedAt) ?? edge),
    Number.NEGATIVE_INFINITY,
  );
  const at = Math.min(now, Math.max(atWall, lastEdge));
  const status = intervalState(plan, log, now).status;
  let next: IntervalLogEntry[];
  if (action === 'start') {
    if (log.length > 0) return null;
    next = startIntervals(plan, at);
  } else if (action === 'pause') {
    if (status !== 'running') return null;
    next = pauseIntervals(plan, log, at);
  } else {
    if (status !== 'paused') return null;
    next = resumeIntervals(plan, log, at);
  }
  return normalizeIntervalLog(plan, next, now);
}

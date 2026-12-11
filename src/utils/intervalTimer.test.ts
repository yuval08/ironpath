import { describe, expect, it } from 'vitest';
import type { IntervalLogEntry, IntervalPlan } from '@/types';
import { makeResult, makeSession } from '@/test/factories';
import {
  closeOpenIntervalLogs,
  formatClock,
  intervalState,
  intervalSteps,
  normalizeIntervalLog,
  pauseIntervals,
  resumeIntervals,
  startIntervals,
  transitionMessage,
  upcomingTransitions,
} from './intervalTimer';

const plan: IntervalPlan = {
  warmUpSeconds: 300,
  cycles: 5,
  work: { seconds: 180, label: 'Fast walk', rpeLow: 6, rpeHigh: 7 },
  recover: { seconds: 180, label: 'Recovery walk', rpeLow: 3, rpeHigh: 4 },
  coolDownSeconds: 300,
};
const T0 = Date.parse('2026-12-15T07:00:00.000Z');
const min = (m: number) => m * 60_000;

describe('intervalSteps', () => {
  it('lays out warm-up, 5 x (fast + recovery) and cool-down for 40 minutes', () => {
    const steps = intervalSteps(plan);
    expect(steps.map((s) => s.title)).toEqual([
      'Warm-up',
      'Fast 1 of 5',
      'Recovery 1 of 5',
      'Fast 2 of 5',
      'Recovery 2 of 5',
      'Fast 3 of 5',
      'Recovery 3 of 5',
      'Fast 4 of 5',
      'Recovery 4 of 5',
      'Fast 5 of 5',
      'Recovery 5 of 5',
      'Cool-down',
    ]);
    const last = steps[steps.length - 1]!;
    expect(last.startOffset + last.seconds).toBe(40 * 60);
    expect(steps[1]).toMatchObject({ kind: 'work', index: 1, rpeLow: 6, rpeHigh: 7 });
  });

  it('skips a zero-length warm-up or cool-down', () => {
    const steps = intervalSteps({ ...plan, warmUpSeconds: 0, coolDownSeconds: 0 });
    expect(steps[0]!.title).toBe('Fast 1 of 5');
    expect(steps).toHaveLength(10);
  });
});

describe('intervalState', () => {
  it('is idle before start with the full session ahead', () => {
    const s = intervalState(plan, [], T0);
    expect(s).toMatchObject({ status: 'idle', segmentRemaining: 300, totalRemaining: 2400 });
    expect(s.current!.title).toBe('Warm-up');
    expect(s.next!.title).toBe('Fast 1 of 5');
  });

  it('derives the segment from wall-clock time', () => {
    const log = startIntervals(plan, T0);
    expect(intervalState(plan, log, T0 + min(4) + 30_500)).toMatchObject({
      status: 'running',
      segmentRemaining: 30,
    });
    const fast2 = intervalState(plan, log, T0 + min(5 + 6 + 1));
    expect(fast2.current!.title).toBe('Fast 2 of 5');
    expect(fast2.segmentRemaining).toBe(120);
    expect(fast2.totalRemaining).toBe(2400 - 12 * 60);
    expect(fast2.next!.title).toBe('Recovery 2 of 5');
    expect(intervalState(plan, log, T0 + min(36)).current!.title).toBe('Cool-down');
    expect(intervalState(plan, log, T0 + min(36)).next).toBeNull();
  });

  it('is done at 40 minutes, and elapsed is capped there', () => {
    const log = startIntervals(plan, T0);
    const s = intervalState(plan, log, T0 + min(55));
    expect(s).toMatchObject({ status: 'done', current: null, totalRemaining: 0 });
    expect(s.elapsedMs).toBe(min(40));
  });

  it('excludes paused time', () => {
    let log = startIntervals(plan, T0);
    log = pauseIntervals(plan, log, T0 + min(2));
    const paused = intervalState(plan, log, T0 + min(30));
    expect(paused).toMatchObject({ status: 'paused', segmentRemaining: 180 });
    log = resumeIntervals(plan, log, T0 + min(30));
    const running = intervalState(plan, log, T0 + min(34));
    expect(running.status).toBe('running');
    expect(running.elapsedMs).toBe(min(6));
    expect(running.current!.title).toBe('Fast 1 of 5');
    expect(running.segmentRemaining).toBe(120);
  });
});

describe('the persisted log', () => {
  it('splits a run at segment boundaries and keeps the current entry open', () => {
    const log = normalizeIntervalLog(plan, startIntervals(plan, T0), T0 + min(7));
    expect(log).toEqual<IntervalLogEntry[]>([
      {
        segment: 'warmUp',
        index: 0,
        startedAt: '2026-12-15T07:00:00.000Z',
        endedAt: '2026-12-15T07:05:00.000Z',
      },
      { segment: 'work', index: 1, startedAt: '2026-12-15T07:05:00.000Z', endedAt: null },
    ]);
    // Idempotent: normalizing again changes nothing, and state is unchanged.
    expect(normalizeIntervalLog(plan, log, T0 + min(7))).toEqual(log);
    expect(intervalState(plan, log, T0 + min(9)).elapsedMs).toBe(min(9));
  });

  it('closes the last entry at the end of the session', () => {
    const log = normalizeIntervalLog(plan, startIntervals(plan, T0), T0 + min(50));
    expect(log).toHaveLength(12);
    expect(log.every((e) => e.endedAt != null)).toBe(true);
    expect(log[11]).toMatchObject({ segment: 'coolDown', endedAt: '2026-12-15T07:40:00.000Z' });
  });

  it('records a pause as a closed entry and the resume as a new one', () => {
    let log = startIntervals(plan, T0);
    log = pauseIntervals(plan, log, T0 + min(6));
    log = resumeIntervals(plan, log, T0 + min(10));
    expect(log.map((e) => [e.segment, e.index, e.endedAt == null])).toEqual([
      ['warmUp', 0, false],
      ['work', 1, false],
      ['work', 1, true],
    ]);
    expect(log[2]!.startedAt).toBe('2026-12-15T07:10:00.000Z');
  });

  it('pause is a no-op when nothing is running', () => {
    const log = pauseIntervals(plan, startIntervals(plan, T0), T0 + min(1));
    expect(pauseIntervals(plan, log, T0 + min(5))).toEqual(log);
  });
});

describe('upcomingTransitions', () => {
  it('lists every remaining transition at wall-clock times, ending with the finish', () => {
    const log = startIntervals(plan, T0);
    const all = upcomingTransitions(plan, log, T0);
    expect(all).toHaveLength(12);
    expect(all[0]).toMatchObject({ at: T0 + min(5) });
    expect(all[0]!.to!.title).toBe('Fast 1 of 5');
    expect(all[11]!.at).toBe(T0 + min(40));
    expect(all[11]!.to).toBeNull();
    const later = upcomingTransitions(plan, log, T0 + min(12));
    expect(later[0]!.from.title).toBe('Fast 2 of 5');
    expect(later[0]!.at).toBe(T0 + min(14));
  });

  it('is empty while paused or before start', () => {
    expect(upcomingTransitions(plan, [], T0)).toEqual([]);
    const paused = pauseIntervals(plan, startIntervals(plan, T0), T0 + 1000);
    expect(upcomingTransitions(plan, paused, T0 + 2000)).toEqual([]);
  });
});

describe('copy', () => {
  it('says walking, never running', () => {
    const steps = intervalSteps(plan);
    const messages = [
      ...steps.map((to) => transitionMessage({ to })),
      transitionMessage({ to: null }),
    ];
    expect(messages[1]).toEqual({ title: 'Fast 1 of 5', body: 'Fast walk · RPE 6–7 · 3:00' });
    expect(messages[0]!.body).toBe('Comfortable walk · 5:00');
    for (const m of messages) expect(`${m.title} ${m.body}`).not.toMatch(/\brun/i);
  });

  it('formats clocks', () => {
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(65)).toBe('1:05');
    expect(formatClock(2400)).toBe('40:00');
    expect(formatClock(3725)).toBe('1:02:05');
  });
});

describe('closeOpenIntervalLogs', () => {
  it('ends a span left running at finish and leaves closed ones alone', () => {
    const now = Date.parse('2026-12-16T07:30:00.000Z');
    const session = makeSession({
      results: [
        makeResult('japanese-interval-walk', [
          {
            intervalLog: [
              {
                segment: 'warmUp',
                index: 0,
                startedAt: '2026-12-16T07:00:00.000Z',
                endedAt: '2026-12-16T07:03:00.000Z',
              },
              { segment: 'work', index: 1, startedAt: '2026-12-16T07:03:00.000Z', endedAt: null },
            ],
          },
        ]),
      ],
    });
    const closed = closeOpenIntervalLogs(session, now);
    expect(closed.results[0]!.sets[0]!.intervalLog!.map((e) => e.endedAt)).toEqual([
      '2026-12-16T07:03:00.000Z',
      '2026-12-16T07:30:00.000Z',
    ]);
    expect(closeOpenIntervalLogs(closed, now)).toBe(closed);
  });
});

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { programFor } from '@/data/programs';
import { makeResult } from '@/test/factories';
import type { ExerciseResult, SetResult } from '@/types';
import { startIntervals } from '@/utils/intervalTimer';
import { ExerciseCard } from './ExerciseCard';

const alerts = vi.hoisted(() => ({
  schedule: vi.fn(async (..._args: unknown[]) => true),
  cancel: vi.fn(async () => {}),
  show: vi.fn(async (..._args: unknown[]) => true),
}));
vi.mock('@/utils/restNotifications', () => ({
  notificationsSupported: () => false,
  restNotificationPermission: async () => null,
  requestRestNotificationPermission: async () => 'denied',
  scheduleIntervalAlerts: alerts.schedule,
  cancelIntervalAlerts: alerts.cancel,
  showIntervalNotification: alerts.show,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const walk = programFor('core-specialization-9wk')
  .buildWeeks({ weightUnit: 'kg' })[0]!
  .days.find((d) => d.dayType === 'cardioA')!
  .prescriptions.find((p) => p.exerciseId === 'japanese-interval-walk')!;
const T0 = Date.parse('2026-12-15T07:00:00.000Z');
const min = (m: number) => m * 60_000;

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
let current: ExerciseResult;
let finished: ReturnType<typeof vi.fn>;
let vibrate: ReturnType<typeof vi.fn>;

function draw() {
  act(() =>
    root!.render(
      <ExerciseCard
        prescription={walk}
        result={current}
        weightUnit="kg"
        isCurrent
        expanded
        onToggleExpand={() => {}}
        onChange={(next) => {
          current = next;
          draw();
        }}
        onRest={() => {}}
        onSetToggled={finished}
      />,
    ),
  );
}

function mount(set: Partial<SetResult> = {}) {
  current = makeResult('japanese-interval-walk', [{ completed: false, ...set }], {
    completed: false,
    plannedSets: 1,
  });
  host = document.createElement('div');
  // Form submission only runs for a connected form.
  document.body.appendChild(host);
  root = createRoot(host);
  draw();
}

const text = (selector: string) => host.querySelector(selector)?.textContent ?? '';
function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  if (!found) throw new Error(`No button "${label}" in: ${host.textContent}`);
  return found;
}
const click = (label: string) => act(() => button(label).click());
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

function type(label: string, value: string) {
  const field = [...host.querySelectorAll('label.field')].find((l) =>
    l.textContent?.includes(label),
  );
  const input = field!.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vibrate = vi.fn();
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
  finished = vi.fn();
  alerts.schedule.mockClear();
  alerts.cancel.mockClear();
  alerts.show.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
  vi.useRealTimers();
});

describe('IntervalWalkCard', () => {
  it('replaces the set rows for an intervals prescription', () => {
    mount();
    expect(host.querySelector('.set-row')).toBeNull();
    expect(text('.interval-title')).toBe('Warm-up');
    expect(text('.interval-clock')).toBe('5:00');
    expect(text('.interval-meta')).toContain('Total left 40:00');
    expect(text('.interval-meta')).toContain('Next: Fast 1 of 5 (3:00)');
    expect(host.textContent).toMatch(/never\s+run/);
  });

  it('starts, schedules every transition upfront, and auto-advances with an alert', () => {
    mount();
    click('Start walk');
    expect(current.sets[0]!.intervalLog).toHaveLength(1);
    expect(alerts.schedule).toHaveBeenCalledTimes(1);
    const scheduled = alerts.schedule.mock.calls[0]![0] as { at: number; title: string }[];
    expect(scheduled).toHaveLength(12);
    expect(scheduled[0]).toMatchObject({ at: T0 + min(5), title: 'Fast 1 of 5' });
    expect(scheduled[11]).toMatchObject({ at: T0 + min(40), title: 'Interval walk complete' });

    advance(min(4) + 30_000);
    expect(text('.interval-clock')).toBe('0:30');
    expect(vibrate).not.toHaveBeenCalled();

    advance(31_000);
    expect(text('.interval-title')).toBe('Fast 1 of 5');
    expect(text('.interval-detail')).toBe('Fast walk · RPE 6–7');
    expect(vibrate).toHaveBeenCalledTimes(1);
    // The transition persists a per-segment log.
    expect(current.sets[0]!.intervalLog!.map((e) => e.segment)).toEqual(['warmUp', 'work']);

    advance(min(3));
    expect(text('.interval-title')).toBe('Recovery 1 of 5');
    expect(vibrate).toHaveBeenCalledTimes(2);
  });

  it('pauses without alerting, cancels the scheduled alerts, and resumes where it stopped', () => {
    mount();
    click('Start walk');
    advance(min(2));
    click('Pause');
    expect(alerts.cancel).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Paused');
    advance(min(10));
    expect(text('.interval-clock')).toBe('3:00');
    expect(vibrate).not.toHaveBeenCalled();
    click('Resume');
    expect(alerts.schedule).toHaveBeenCalledTimes(2);
    const scheduled = alerts.schedule.mock.calls[1]![0] as { at: number }[];
    expect(scheduled[0]!.at).toBe(T0 + min(12) + min(3));
    advance(min(3));
    expect(text('.interval-title')).toBe('Fast 1 of 5');
  });

  it('survives a reload from the persisted log, rescheduling without a stale alert', () => {
    vi.setSystemTime(T0 + min(13));
    mount({ intervalLog: startIntervals(walk.intervals!, T0) });
    expect(text('.interval-title')).toBe('Fast 2 of 5');
    expect(text('.interval-clock')).toBe('1:00');
    expect(vibrate).not.toHaveBeenCalled();
    expect(alerts.schedule).toHaveBeenCalledTimes(1);
    expect((alerts.schedule.mock.calls[0]![0] as unknown[]).length).toBe(9);
  });

  it('opens the log at the end, prefilled with watch heart rate, and completes the walk', () => {
    mount({ avgHeartRate: 128, maxHeartRate: 151 });
    click('Start walk');
    for (let m = 0; m < 41; m += 1) advance(min(1));
    // One cue per transition: 11 segment changes plus the finish.
    expect(vibrate).toHaveBeenCalledTimes(12);
    expect(host.querySelector('.interval-form')).not.toBeNull();
    expect(host.textContent).toContain('Heart rate came from your watch');
    const value = (label: string) =>
      [...host.querySelectorAll('label.field')]
        .find((l) => l.textContent?.includes(label))!
        .querySelector('input')!.value;
    expect(value('Avg HR')).toBe('128');
    expect(value('Max HR')).toBe('151');
    expect(value('Minutes walked')).toBe('40');

    type('Fast speed', '6.5');
    type('Recovery speed', '4.8');
    type('Incline', '2');
    type('Distance', '3.45');
    click('Complete walk');

    const set = current.sets[0]!;
    expect(set).toMatchObject({
      completed: true,
      workSpeed: 6.5,
      recoverSpeed: 4.8,
      treadmillIncline: 2,
      distanceMeters: 3450,
      avgHeartRate: 128,
      maxHeartRate: 151,
      durationSeconds: 2400,
    });
    expect(set.intervalLog).toHaveLength(12);
    expect(set.intervalLog!.every((e) => e.endedAt != null)).toBe(true);
    expect(current.completed).toBe(true);
    expect(finished).toHaveBeenCalledWith(true);
    expect(host.textContent).toContain('Walk logged');
  });

  it('buzzes once, not per missed segment, when a suspended page wakes up', () => {
    mount();
    click('Start walk');
    advance(min(13));
    expect(text('.interval-title')).toBe('Fast 2 of 5');
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it('ends early into the log form, and Back to timer leaves it paused', () => {
    mount();
    click('Start walk');
    advance(min(7));
    click('End early');
    expect(alerts.cancel).toHaveBeenCalled();
    expect(host.querySelector('.interval-form')).not.toBeNull();
    click('Back to timer');
    expect(host.textContent).toContain('Paused');
    click('End early');
    click('Complete walk');
    expect(current.sets[0]).toMatchObject({ completed: true, durationSeconds: 420 });
  });

  it('can be logged without the timer', () => {
    mount();
    click('Log without timer');
    type('Distance', '3');
    click('Complete walk');
    expect(current.sets[0]).toMatchObject({ completed: true, distanceMeters: 3000 });
    expect(current.sets[0]!.intervalLog).toBeUndefined();
  });
});

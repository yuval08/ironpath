import { expect, it } from 'vitest';
import { watchCardMessage } from './WatchWorkoutHandoff';

const base = {
  onWatch: false,
  confirmed: false,
  autoSend: true,
  link: 'shared' as const,
  auto: undefined,
};

it('shows the workout as on the watch once auto-send delivered it', () => {
  expect(watchCardMessage({ ...base, onWatch: true, confirmed: true })).toBe(
    'On your watch. Log sets and rest from either screen.',
  );
  expect(watchCardMessage({ ...base, onWatch: true })).toContain('Waiting for it to confirm');
});

it('explains a skip for another unfinished workout and a failure', () => {
  expect(
    watchCardMessage({ ...base, auto: { state: 'skipped', reason: 'otherWorkout' } }),
  ).toContain('another unfinished workout');
  expect(watchCardMessage({ ...base, auto: { state: 'failed', error: 'x' } })).toContain(
    'retries when the watch reconnects',
  );
});

it('keeps the manual prompt when auto-send is off', () => {
  expect(watchCardMessage({ ...base, autoSend: false, link: 'offline' })).toBe(
    'Send this workout to see it on your watch.',
  );
  expect(watchCardMessage({ ...base, link: 'offline' })).toContain('when it reconnects');
});

import { describe, expect, it } from 'vitest';
import { makeResult } from '@/test/factories';
import {
  advanceHold,
  holdCue,
  holdRemainingMs,
  holdSide,
  pastLow,
  startHold,
  tapHold,
  withHeldSeconds,
} from './holdTimer';

const range = { low: 30, high: 45 };

describe('hold timer', () => {
  it('runs ready, left, switch, right and logs the top of the range', () => {
    const start = startHold(range, 2, 0);
    expect(advanceHold(start, 4_999)).toBe(start);
    const left = advanceHold(start, 5_000);
    expect([left.phase, holdSide(left), holdRemainingMs(left, 5_000)]).toEqual([
      'hold',
      'Left',
      45_000,
    ]);
    const switching = advanceHold(left, 50_000);
    expect([switching.phase, holdSide(switching)]).toEqual(['switch', 'Right']);
    expect(advanceHold(switching, 55_000).phase).toBe('hold');
    // A page suspended for the whole set still lands on the same result.
    expect(advanceHold(start, 900_000)).toMatchObject({ phase: 'done', held: [45, 45] });
  });

  it('records the real seconds when stopped early, and lets the countdown be skipped', () => {
    const left = advanceHold(startHold(range, 2, 0), 5_000);
    const right = tapHold(tapHold(left, 37_400), 40_000);
    expect(right).toMatchObject({ phase: 'hold', held: [32] });
    expect(tapHold(right, 68_000)).toMatchObject({ phase: 'done', held: [32, 28] });
  });

  it('cues the start, the low target and the end once each', () => {
    let timer = startHold(range, 1, 0);
    let seen = 0;
    const cues: [number, string][] = [];
    for (let now = 0; now <= 60_000; now += 250) {
      const next = advanceHold(timer, now);
      const cue = holdCue(timer, seen, next, now);
      if (cue) cues.push([now, cue]);
      timer = next;
      seen = now;
    }
    expect(cues).toEqual([
      [5_000, 'start'],
      [35_000, 'low'],
      [50_000, 'end'],
    ]);
  });

  it('counts up without a target until stopped', () => {
    const hang = advanceHold(startHold({}, 1, 0), 600_000);
    expect(hang.phase).toBe('hold');
    expect(holdRemainingMs(hang, 600_000)).toBeNull();
    expect(pastLow(hang, 600_000)).toBe(false);
    expect(tapHold(hang, 66_000).held).toEqual([61]);
  });

  it('writes one duration, or both sides with the shorter as the duration', () => {
    const set = makeResult('side-plank', [{ completed: false }]).sets[0]!;
    expect(withHeldSeconds(set, [40])).toMatchObject({ durationSeconds: 40 });
    expect(withHeldSeconds(set, [45, 38])).toMatchObject({
      durationLeft: 45,
      durationRight: 38,
      durationSeconds: 38,
    });
  });
});

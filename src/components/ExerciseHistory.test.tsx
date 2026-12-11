import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { makeSet } from '@/test/factories';
import type { PerformanceSnapshot } from '@/utils/doubleProgression';
import { ExerciseHistory } from './ExerciseHistory';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function lines(history: PerformanceSnapshot[]) {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<ExerciseHistory history={history} weightUnit="lb" />));
  cleanup = async () => act(async () => root.unmount());
  return [...host.querySelectorAll('.history-sets li')].map((li) =>
    li.textContent!.slice(li.querySelector('.history-set-no')!.textContent!.length),
  );
}

const snap = (sets: ReturnType<typeof makeSet>[]): PerformanceSnapshot => ({
  date: '2026-12-28',
  weight: null,
  band: null,
  reps: [],
  rir: [],
  sets: sets.map((set, i) => ({ ...set, setNumber: i + 1 })),
});

describe('ExerciseHistory', () => {
  it('shows the drop beside its working set, with both loads', async () => {
    expect(
      await lines([
        snap([
          makeSet({ weight: 60, reps: 9, rir: 1 }),
          makeSet({
            weight: 60,
            reps: 8,
            rir: 1,
            drops: [{ weight: 45, reps: 10, rir: 1, completed: true }],
          }),
        ]),
      ]),
    ).toEqual(['60 lb × 9 RIR 1', '60 lb × 8 RIR 1 + drop 45 lb × 10']);
  });

  it('shows per-side holds, and older single-duration rows still render', async () => {
    expect(
      await lines([
        snap([
          makeSet({ durationLeft: 40, durationRight: 35, weight: 30 }),
          makeSet({ durationLeft: 40, durationRight: 40 }),
          makeSet({ durationSeconds: 30 }),
        ]),
      ]),
    ).toEqual(['30 lb × 40 s L · 35 s R', '40 s / side', '30 s']);
  });
});

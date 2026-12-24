import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makePlan, makeResult, makeSession, makeSettings } from '@/test/factories';
import { db } from '@/db/db';
import { completeSession, getSuggestions, SessionChangedError } from '@/db/repository';
import { WatchTimeoutError } from '@/watch/transport';
import WorkoutScreen from './WorkoutScreen';
import { WorkoutAlertsProvider } from '@/state/WorkoutAlertsProvider';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), toast: vi.fn(), data: {} as unknown }));
vi.mock('react-router-dom', () => ({
  useParams: () => ({ sessionId: 'session_test' }),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/state/AppDataProvider', () => ({ useAppData: () => mocks.data }));
vi.mock('@/state/ToastProvider', () => ({ useToast: () => ({ toast: mocks.toast }) }));
/** Set per test to hold or fail the watch barrier; the real one runs otherwise. */
const barrier = vi.hoisted(() => ({ begin: null as null | ((id: string) => Promise<unknown>) }));
vi.mock('@/watch/transport', async (original) => {
  const actual = await original<typeof import('@/watch/transport')>();
  return {
    ...actual,
    beginFinish: (id: string) => (barrier.begin ?? actual.beginFinish)(id),
  };
});
vi.mock('@/db/repository', async (original) => ({
  ...(await original<typeof import('@/db/repository')>()),
  completeSession: vi.fn(),
  getSuggestions: vi.fn(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let cleanup: (() => Promise<void>) | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  barrier.begin = null;
  await db.sessions.clear();
  await db.plans.clear();
  await db.meta.clear();
  const plan = makePlan();
  const session = makeSession({
    id: 'session_test',
    status: 'inProgress',
    completedAt: null,
    dayId: plan.weeks[0]!.days[0]!.id,
    // No exercises: focus the completion flow rather than exercise input behavior.
    results: [],
  });
  await db.plans.put(plan);
  await db.sessions.put(session);
  mocks.data = { plan, settings: makeSettings(), sessions: [session] };
  vi.mocked(getSuggestions).mockResolvedValue([]);
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function render(openFinish = true) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () =>
    root.render(
      <WorkoutAlertsProvider>
        <WorkoutScreen />
      </WorkoutAlertsProvider>,
    ),
  );
  await act(async () => {
    await db.sessions.get('session_test');
  });
  const click = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === label,
    );
    expect(button, `Button ${label}`).toBeDefined();
    await act(async () => button!.click());
  };
  if (openFinish) await click('Finish workout');
  return { host, click };
}

describe('workout completion failure recovery', () => {
  it('shows the owning plan’s exercise cards after the active plan has changed', async () => {
    const owner = makePlan();
    const prescription = owner.weeks[0]!.days[0]!.prescriptions[0]!;
    const stored = (await db.sessions.get('session_test'))!;
    const session = {
      ...stored,
      results: [
        makeResult(prescription.exerciseId, [{ reps: 8 }], {
          prescriptionId: prescription.id,
          completed: false,
        }),
      ],
    };
    await db.sessions.put(session);
    mocks.data = {
      plan: makePlan({ id: 'other_plan', weeks: [] }),
      settings: makeSettings(),
      sessions: [session],
    };

    const ui = await render(false);

    expect(ui.host.querySelector(`#ex-${prescription.id}`)).not.toBeNull();
    expect(ui.host.querySelector('h2')!.textContent).toBe(owner.weeks[0]!.days[0]!.title);
  });

  it('enables retry after a failed workout write and completes on the next attempt', async () => {
    vi.mocked(completeSession)
      .mockRejectedValueOnce(new Error('Storage failed'))
      .mockImplementationOnce(async (s) => s);
    const ui = await render();
    await ui.click('Save & complete workout');
    expect(mocks.navigate).not.toHaveBeenCalled();
    await act(async () => {
      await vi.waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith('Could not save workout. Please try again.'),
      );
    });
    const retry = [...document.querySelectorAll('button')].find(
      (b) => b.textContent === 'Save & complete workout',
    )!;
    expect(retry.disabled).toBe(false);

    await ui.click('Save & complete workout');
    await act(async () => {
      await vi.waitFor(() => expect(completeSession).toHaveBeenCalledTimes(2));
    });
    expect(vi.mocked(completeSession).mock.lastCall![0].status).toBe('completed');
    await act(async () => {
      await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/progress'));
    });
  });

  it('leaves a successfully saved workout when updating suggestions fails', async () => {
    vi.mocked(completeSession).mockImplementationOnce(async (s) => s);
    vi.mocked(getSuggestions).mockRejectedValueOnce(new Error('Suggestions failed'));
    const ui = await render();
    await ui.click('Save & complete workout');
    await act(async () => {
      await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/progress'));
    });
    expect(completeSession).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/progress');
    expect(mocks.toast).toHaveBeenCalledWith(
      'Workout saved. Records or suggestions could not be updated.',
    );
  });
  it('finishes from the latest imported database values rather than the open screen copy', async () => {
    vi.mocked(completeSession).mockImplementationOnce(async (s) => s);
    const ui = await render();
    await db.sessions.update('session_test', {
      sessionNotes: 'Imported while screen was open',
      syncRevision: 4,
    });
    await ui.click('Save & complete workout');
    await act(async () => {
      await vi.waitFor(() => expect(completeSession).toHaveBeenCalledOnce());
    });
    expect(vi.mocked(completeSession).mock.lastCall![0]).toMatchObject({
      sessionNotes: 'Imported while screen was open',
      syncRevision: 4,
    });
    await act(async () => {
      await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/progress'));
    });
  });

  it('keeps a watch import and a later phone set edit instead of refusing a stale save', async () => {
    const owner = makePlan();
    const prescription = owner.weeks[0]!.days[0]!.prescriptions[0]!;
    const stored = (await db.sessions.get('session_test'))!;
    const session = {
      ...stored,
      syncRevision: 0,
      warmUpCompletedAt: new Date().toISOString(),
      results: [
        makeResult(
          prescription.exerciseId,
          [
            { id: 'set-1', completed: false, reps: null },
            { id: 'set-2', completed: false, reps: null },
          ],
          { prescriptionId: prescription.id, completed: false },
        ),
      ],
    };
    await db.sessions.put(session);
    mocks.data = { plan: owner, settings: makeSettings(), sessions: [session] };
    const ui = await render(false);
    // A watch import lands while the screen is open (v1 refused the next phone save).
    await act(async () => {
      await db.sessions.update('session_test', {
        syncRevision: 1,
        results: [
          {
            ...session.results[0]!,
            sets: session.results[0]!.sets.map((set) =>
              set.id === 'set-1' ? { ...set, completed: true, reps: 9 } : set,
            ),
          },
        ],
      });
    });
    // Renders flush only when act() ends, so poll outside of it.
    const imported = '[aria-label="Mark set 1 of 2 incomplete"]';
    for (let i = 0; i < 20 && !ui.host.querySelector(imported); i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
    expect(ui.host.querySelector(imported)).not.toBeNull();
    await act(async () =>
      ui.host.querySelector<HTMLButtonElement>('[aria-label="Mark set 2 of 2 complete"]')!.click(),
    );
    await act(async () => {
      await vi.waitFor(async () => {
        const sets = (await db.sessions.get('session_test'))!.results[0]!.sets;
        expect(sets.map((set) => set.completed)).toEqual([true, true]);
        expect(sets[0]!.reps).toBe(9);
      });
    });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('skips the rest a set started when that set is un-ticked, but not a later set’s rest', async () => {
    const owner = makePlan();
    const prescription = { ...owner.weeks[0]!.days[0]!.prescriptions[0]!, restSeconds: 60 };
    owner.weeks[0]!.days[0]!.prescriptions[0] = prescription;
    const stored = (await db.sessions.get('session_test'))!;
    const session = {
      ...stored,
      syncRevision: 0,
      warmUpCompletedAt: new Date().toISOString(),
      results: [
        makeResult(
          prescription.exerciseId,
          [
            { id: 'set-1', completed: false, reps: null },
            { id: 'set-2', completed: false, reps: null },
          ],
          { prescriptionId: prescription.id, completed: false },
        ),
      ],
    };
    await db.sessions.put(session);
    await db.plans.put(owner);
    // Keep the card open once both sets are done.
    mocks.data = {
      plan: owner,
      settings: makeSettings({ autoCollapseCompleted: false }),
      sessions: [session],
    };
    const ui = await render(false);
    const press = async (label: string) => {
      for (let i = 0; i < 20 && !ui.host.querySelector(`[aria-label="${label}"]`); i++)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
      await act(async () =>
        ui.host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(),
      );
    };
    const resting = () => ui.host.querySelector('.rest-overlay') != null;
    await press('Mark set 1 of 2 complete');
    expect(resting()).toBe(true);
    await press('Mark set 1 of 2 incomplete');
    expect(resting()).toBe(false);
    // Set 1 again, then set 2 restarts the rest: un-ticking set 1 leaves set 2's rest.
    await press('Mark set 1 of 2 complete');
    await press('Mark set 2 of 2 complete');
    expect(resting()).toBe(true);
    await press('Mark set 1 of 2 incomplete');
    expect(resting()).toBe(true);
    // A preset rest has no source set and survives un-ticking.
    const preset = [...ui.host.querySelectorAll('button')].find((b) => b.textContent === '45s')!;
    await act(async () => preset.click());
    await press('Mark set 2 of 2 incomplete');
    expect(resting()).toBe(true);
  });
});

describe('logging a set asks for reps and effort', () => {
  type Prescription = NonNullable<
    ReturnType<typeof makePlan>['weeks'][number]['days'][number]
  >['prescriptions'][number];
  type Sets = Parameters<typeof makeResult>[1];

  async function open(patch: Partial<Prescription>, sets: Sets) {
    const owner = makePlan();
    const prescription = {
      ...owner.weeks[0]!.days[0]!.prescriptions[0]!,
      restSeconds: 60,
      targetRirLow: 1,
      targetRirHigh: 2,
      ...patch,
    };
    owner.weeks[0]!.days[0]!.prescriptions[0] = prescription;
    const session = {
      ...(await db.sessions.get('session_test'))!,
      syncRevision: 0,
      warmUpCompletedAt: new Date().toISOString(),
      results: [
        makeResult(prescription.exerciseId, sets, {
          prescriptionId: prescription.id,
          completed: false,
        }),
      ],
    };
    await db.sessions.put(session);
    await db.plans.put(owner);
    mocks.data = {
      plan: owner,
      settings: makeSettings({ autoCollapseCompleted: false }),
      sessions: [session],
    };
    const ui = await render(false);
    const button = (label: string) =>
      document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    const press = async (label: string) => {
      for (let i = 0; i < 20 && !button(label); i++)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
      await act(async () => button(label)!.click());
    };
    const sheet = () => document.querySelector('.set-logged');
    const saved = async () => {
      await act(async () => editorSettled());
      return (await db.sessions.get('session_test'))!.results[0]!.sets;
    };
    return { ...ui, press, sheet, saved };
  }
  const openSets: Sets = [
    { id: 'set-1', completed: false, reps: null },
    { id: 'set-2', completed: false, reps: null },
  ];

  it('saves the set and rests at once, then stores reps and RIR without touching the rest', async () => {
    const ui = await open({}, [{ id: 'set-1', completed: false, reps: 8 }, openSets![1]!]);
    await ui.press('Mark set 1 of 2 complete');
    expect(ui.host.querySelector('.rest-overlay')).not.toBeNull();
    expect(ui.sheet()!.querySelector('[role="timer"]')!.textContent).toMatch(/Rest (1:00|0:59)/);
    expect((await ui.saved())[0]).toMatchObject({ completed: true, reps: 8, rir: null });
    await ui.press('Reps more');
    await ui.press('RIR 2');
    expect((await ui.saved())[0]).toMatchObject({ completed: true, reps: 9, rir: 2 });
    expect(ui.host.querySelector('.rest-overlay')).not.toBeNull();
    // Tapping the choice again clears it.
    await ui.press('RIR 2');
    expect((await ui.saved())[0]).toMatchObject({ rir: null });
    await ui.click('Done');
    expect(ui.sheet()).toBeNull();
  });

  it('stays away from ramp sets, un-ticking, complete rows and Complete all', async () => {
    const ui = await open({ rampSets: 1 }, [
      { id: 'ramp', isWarmUp: true, completed: false, reps: null },
      { id: 'set-1', completed: false, reps: 8, rir: 1 },
      { id: 'set-2', completed: false, reps: null },
    ]);
    await ui.press('Mark set Ramp 1 complete');
    expect(ui.sheet()).toBeNull();
    await ui.press('Mark set 1 of 2 complete');
    expect(ui.sheet()).toBeNull();
    await ui.press('Mark set 1 of 2 incomplete');
    expect(ui.sheet()).toBeNull();
    await ui.click('Complete all');
    expect(ui.sheet()).toBeNull();
  });

  it('times both sides of a hold, logs the seconds held and then asks for RIR', async () => {
    const ui = await open(
      { entryStyle: 'timePerSide', durationSecondsLow: 30, durationSecondsHigh: 45 },
      openSets,
    );
    const start = [...ui.host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Time set 1'),
    )!;
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now');
    const tick = async (seconds: number) => {
      clock.mockReturnValue(at + seconds * 1000);
      await act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
    };
    try {
      clock.mockReturnValue(at);
      await act(async () => start.click());
      const text = () => document.querySelector('.hold-timer')?.textContent;
      expect(text()).toContain('Get ready · Left');
      await tick(6);
      expect(text()).toContain('Stop');
      await tick(37);
      await ui.click('Stop');
      expect(text()).toContain('Switch sides · Right next');
      await tick(43);
      await tick(90);
      expect(text()).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(ui.sheet()).not.toBeNull();
    expect((await ui.saved())[0]).toMatchObject({
      completed: true,
      durationLeft: 32,
      durationRight: 45,
      durationSeconds: 32,
    });
  });
});

describe('drop segments gate the rest (Phase 4)', () => {
  it('starts no rest on the working set, rests on the drop, and un-ticking the drop skips it', async () => {
    const owner = makePlan();
    const prescription = {
      ...owner.weeks[0]!.days[0]!.prescriptions[0]!,
      restSeconds: 60,
      weightIncrement: 5,
      dropSet: {
        setNumber: 2,
        drops: 1,
        reductionPercent: 25,
        repsLow: 8,
        repsHigh: 12,
        targetRir: 1,
        restBeforeDropSeconds: 0,
      },
    };
    owner.weeks[0]!.days[0]!.prescriptions[0] = prescription;
    const stored = (await db.sessions.get('session_test'))!;
    const session = {
      ...stored,
      syncRevision: 0,
      warmUpCompletedAt: new Date().toISOString(),
      results: [
        makeResult(
          prescription.exerciseId,
          [
            { id: 'set-1', completed: true, reps: 10, weight: 60 },
            { id: 'set-2', completed: false, reps: null, weight: 60 },
          ],
          { prescriptionId: prescription.id, completed: false },
        ),
      ],
    };
    await db.sessions.put(session);
    await db.plans.put(owner);
    // Keep the card open once the drop finishes the exercise.
    mocks.data = {
      plan: owner,
      settings: makeSettings({ autoCollapseCompleted: false }),
      sessions: [session],
    };
    const ui = await render(false);
    const press = async (label: string) => {
      for (let i = 0; i < 20 && !ui.host.querySelector(`[aria-label="${label}"]`); i++)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
      await act(async () =>
        ui.host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click(),
      );
    };
    const resting = () => ui.host.querySelector('.rest-overlay') != null;

    await press('Mark set 2 of 2 complete');
    expect(resting()).toBe(false);
    await press('Mark set 2 drop complete');
    expect(resting()).toBe(true);
    await press('Mark set 2 drop incomplete');
    expect(resting()).toBe(false);
    await act(async () => {
      await editorSettled();
    });
    const saved = (await db.sessions.get('session_test'))!;
    expect(saved.results[0]!.sets[1]).toMatchObject({ completed: true, weight: 60 });
    expect(saved.results[0]!.sets[1]!.drops).toEqual([
      { weight: 45, reps: null, rir: null, completed: false },
    ]);
  });
});

/** Lets the editor's FIFO commit chain reach the database. */
async function editorSettled() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('finish waits on the watch with visible progress', () => {
  const saveButton = () => document.querySelector<HTMLButtonElement>('.sheet .btn.primary')!;

  it('shows what it is waiting for, then completes when the watch confirms', async () => {
    let confirm!: () => void;
    barrier.begin = () => new Promise((resolve) => (confirm = () => resolve({ freezeId: '' })));
    vi.mocked(completeSession).mockImplementationOnce(async (s) => s);
    const ui = await render();
    await ui.click('Save & complete workout');
    expect(saveButton().textContent).toBe('Waiting for watch…');
    expect(document.querySelector('.sheet [role="status"]')!.textContent).toContain('10 s');
    expect(saveButton().disabled).toBe(true);
    await act(async () => confirm());
    await act(async () => {
      await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/progress'));
    });
  });

  it('offers completing without the watch when the barrier times out', async () => {
    barrier.begin = () => Promise.reject(new WatchTimeoutError('The watch has not confirmed.'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const ui = await render();
    await ui.click('Save & complete workout');
    await act(async () => {
      await vi.waitFor(() =>
        expect(mocks.toast).toHaveBeenCalledWith('The watch has not confirmed.'),
      );
    });
    expect(confirm).toHaveBeenCalledOnce();
    expect(completeSession).not.toHaveBeenCalled();
    expect(saveButton()).toMatchObject({ textContent: 'Save & complete workout', disabled: false });
    confirm.mockRestore();
  });

  it('retries once from the latest values when a watch set lands during the save', async () => {
    vi.mocked(completeSession)
      .mockRejectedValueOnce(new SessionChangedError('changed'))
      .mockImplementationOnce(async (s) => s);
    const ui = await render();
    await ui.click('Save & complete workout');
    await act(async () => {
      await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/progress'));
    });
    expect(completeSession).toHaveBeenCalledTimes(2);
    expect(mocks.toast).not.toHaveBeenCalledWith('Could not save workout. Please try again.');
  });
});

describe('workout stopwatch survives an app kill', () => {
  const timer = () => document.querySelector('.timer-value')!.textContent;

  it('counts the time the app was killed for while the timer ran', async () => {
    await db.sessions.update('session_test', {
      elapsedSeconds: 100,
      elapsedSavedAt: Date.now() - 60_000,
      timerPaused: false,
    });
    await render(false);
    expect(timer()).toBe('2:40');
    expect(document.querySelector('[aria-label="Pause timer"]')).not.toBeNull();
  });

  it('reopens a paused workout paused, and saves a pause at once', async () => {
    await db.sessions.update('session_test', {
      elapsedSeconds: 100,
      elapsedSavedAt: Date.now() - 60_000,
      timerPaused: true,
    });
    await render(false);
    expect(timer()).toBe('1:40');
    const start = document.querySelector<HTMLButtonElement>('[aria-label="Start timer"]')!;
    await act(async () => start.click());
    await act(async () => {
      await vi.waitFor(async () =>
        expect((await db.sessions.get('session_test'))!.timerPaused).toBe(false),
      );
    });
    const pause = document.querySelector<HTMLButtonElement>('[aria-label="Pause timer"]')!;
    await act(async () => pause.click());
    await act(async () => {
      await vi.waitFor(async () =>
        expect((await db.sessions.get('session_test'))!.timerPaused).toBe(true),
      );
    });
  });
});

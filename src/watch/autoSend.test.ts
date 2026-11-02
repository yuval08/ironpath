import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/db';
import { makePlan, makeSettings } from '@/test/factories';
import { createSession, saveSession } from '@/db/repository';
import type { WorkoutPlan, WorkoutSession } from '@/types';
import type { WatchCompat } from '@/utils/watchLink';
import {
  autoSendStatus,
  autoSendToWatch,
  reconcileWatchInbox,
  sendWorkoutToWatch,
  subscribeAutoSend,
  watchSelection,
} from './transport';
import type { WorkPacket } from './protocol';

const native = vi.hoisted(() => ({
  inspectWorkout: vi.fn(),
  completeWorkoutCommand: vi.fn(),
  flushWorkout: vi.fn(),
  publishWorkout: vi.fn(),
  controlWorkout: vi.fn(),
  compat: vi.fn(),
  recordDiagnostic: vi.fn(),
}));
const rest = vi.hoisted(() => ({ closeCoordinatedRest: vi.fn() }));
vi.mock('@/utils/watchLink', async (original) => ({
  ...(await original<typeof import('@/utils/watchLink')>()),
  watchLinkSupported: () => true,
  watchCompat: () => native.compat().catch(() => null),
  WatchLink: native,
}));
vi.mock('./restCoordinator', () => rest);

const shared: WatchCompat = {
  phoneProtocols: [1, 2],
  peer: {
    nodeId: 'node',
    name: 'Galaxy Watch',
    reachable: true,
    protocols: [1, 2],
    versionName: '0.6.0',
    versionCode: 6,
    helloAt: 1,
  },
  sharedMode: true,
  reason: 'ok',
};

let compat: WatchCompat | null;
let confirmation: unknown;
let lastPublished: WorkPacket | null;
let published: WorkPacket[];
let controls: WorkPacket[];
let plan: WorkoutPlan;

beforeEach(async () => {
  vi.resetAllMocks();
  await Promise.all([db.sessions.clear(), db.plans.clear(), db.settings.clear(), db.meta.clear()]);
  compat = shared;
  confirmation = null;
  lastPublished = null;
  published = [];
  controls = [];
  native.flushWorkout.mockResolvedValue(undefined);
  native.recordDiagnostic.mockResolvedValue(undefined);
  native.compat.mockImplementation(async () => {
    if (!compat) throw new Error('not implemented');
    return compat;
  });
  native.inspectWorkout.mockImplementation(async () => ({
    inbox: [],
    controlConfirmation: null,
    confirmation,
    published: lastPublished,
    compat: compat ?? undefined,
    watchStatus: null,
  }));
  native.publishWorkout.mockImplementation(async ({ packet: message }) => {
    published.push(message);
    lastPublished = message;
  });
  native.controlWorkout.mockImplementation(async ({ packet: message }) => {
    controls.push(message);
  });
  rest.closeCoordinatedRest.mockResolvedValue(undefined);
  plan = makePlan();
  const day = plan.weeks[0]!.days[0]!;
  await db.plans.put({ ...plan, weeks: [{ ...plan.weeks[0]!, days: [day] }] });
  await db.settings.put(makeSettings());
});

async function startSession(): Promise<WorkoutSession> {
  const session = await createSession(plan, plan.weeks[0]!.days[0]!);
  return (await saveSession({ ...session, warmUpCompletedAt: new Date().toISOString() }))!;
}

const autoSendEvents = () =>
  native.recordDiagnostic.mock.calls
    .map(([event]) => event as { type: string; sessionId?: string; data: Record<string, unknown> })
    .filter((event) => event.type === 'js.autoSend');

describe('autoSendToWatch', () => {
  it('sends an in-progress workout to the shared watch and records it', async () => {
    const session = await startSession();
    const result = await autoSendToWatch(session.id, 'open');
    expect(result).toMatchObject({ state: 'sent' });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ version: 2, type: 'snapshot' });
    expect(await watchSelection()).toMatchObject({ sessionId: session.id, mode: 'shared' });
    expect(autoSendEvents()).toEqual([
      expect.objectContaining({
        sessionId: session.id,
        data: expect.objectContaining({ trigger: 'open', result: 'sent' }),
      }),
    ]);
    expect(autoSendStatus(session.id)).toEqual(result);
  });

  it('is a no-op once the watch shows this workout, and overlapping calls send once', async () => {
    const session = await startSession();
    const [first, second] = await Promise.all([
      autoSendToWatch(session.id, 'open'),
      autoSendToWatch(session.id, 'reconnect'),
    ]);
    expect(first).toBe(second);
    expect(published).toHaveLength(1);
    confirmation = { id: published[0]!.id, body: { state: 'received', reason: '' } };
    await reconcileWatchInbox();
    expect(await autoSendToWatch(session.id, 'resume')).toEqual({
      state: 'skipped',
      reason: 'alreadyOnWatch',
    });
    expect(published).toHaveLength(1);
  });

  it('skips while another session is being auto-sent', async () => {
    const a = await startSession();
    const b = await startSession();
    const running = autoSendToWatch(a.id);
    expect(await autoSendToWatch(b.id)).toEqual({ state: 'skipped', reason: 'busy' });
    await running;
  });

  it('never switches away from a different unfinished workout on the watch', async () => {
    const saturday = await startSession();
    await sendWorkoutToWatch(saturday.id);
    const today = await startSession();
    const sentBefore = published.length;
    expect(await autoSendToWatch(today.id)).toEqual({ state: 'skipped', reason: 'otherWorkout' });
    expect(published).toHaveLength(sentBefore);
    expect(controls).toHaveLength(0); // no freeze for a switch
    expect(await watchSelection()).toMatchObject({ sessionId: saturday.id });
    expect(autoSendEvents().at(-1)?.data).toMatchObject({
      result: 'skipped',
      reason: 'otherWorkout',
    });
  });

  it('replaces a completed workout the watch still shows', async () => {
    const yesterday = await startSession();
    await sendWorkoutToWatch(yesterday.id);
    await db.sessions.update(yesterday.id, { status: 'completed' });
    const today = await startSession();
    expect(await autoSendToWatch(today.id)).toMatchObject({ state: 'sent' });
    expect(await watchSelection()).toMatchObject({ sessionId: today.id, mode: 'shared' });
  });

  it('replaces a closed selection of another workout', async () => {
    const yesterday = await startSession();
    await sendWorkoutToWatch(yesterday.id);
    const selected = (await watchSelection())!;
    await db.meta.put({ key: 'watch:selected', value: { ...selected, owner: 'closed' } });
    const today = await startSession();
    expect(await autoSendToWatch(today.id)).toMatchObject({ state: 'sent' });
  });

  it('does not resend a workout the watch closed', async () => {
    const session = await startSession();
    await sendWorkoutToWatch(session.id);
    const selected = (await watchSelection())!;
    await db.meta.put({ key: 'watch:selected', value: { ...selected, owner: 'closed' } });
    const before = published.length;
    expect(await autoSendToWatch(session.id)).toEqual({
      state: 'skipped',
      reason: 'closedOnWatch',
    });
    expect(published).toHaveLength(before);
  });

  it('respects the setting', async () => {
    const session = await startSession();
    await db.settings.put(makeSettings({ autoSendToWatch: false }));
    expect(await autoSendToWatch(session.id)).toEqual({ state: 'skipped', reason: 'disabled' });
    expect(published).toHaveLength(0);
  });

  it('skips a completed workout', async () => {
    const session = await startSession();
    await db.sessions.update(session.id, { status: 'completed' });
    expect(await autoSendToWatch(session.id)).toEqual({
      state: 'skipped',
      reason: 'notInProgress',
    });
  });

  it.each([
    ['noWatch', null],
    ['noWatch', { ...shared, peer: null, sharedMode: false, reason: 'noWatch' }],
    ['noWatch', { ...shared, sharedMode: false, reason: 'multipleWatches' }],
    ['unreachable', { ...shared, peer: { ...shared.peer!, reachable: false } }],
    ['notShared', { ...shared, sharedMode: false, reason: 'watchUpdateRequired' }],
  ] as const)('skips with %s for compat %j', async (reason, value) => {
    const session = await startSession();
    compat = value as WatchCompat | null;
    expect(await autoSendToWatch(session.id)).toEqual({ state: 'skipped', reason });
    expect(published).toHaveLength(0);
  });

  it('reports a failure without throwing and retries on the next trigger', async () => {
    const session = await startSession();
    const changes = vi.fn();
    const unsubscribe = subscribeAutoSend(changes);
    native.publishWorkout.mockRejectedValueOnce(new Error('Connect exactly one Ironpath watch'));
    const failed = await autoSendToWatch(session.id, 'open');
    expect(failed).toMatchObject({ state: 'failed' });
    expect(autoSendStatus(session.id)).toEqual(failed);
    expect(autoSendEvents().at(-1)?.data).toMatchObject({ result: 'failed' });
    expect(await autoSendToWatch(session.id, 'reconnect')).toMatchObject({ state: 'sent' });
    expect(changes).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

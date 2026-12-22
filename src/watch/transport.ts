import { version as appVersion } from '../../package.json';
import { db, SETTINGS_ID } from '@/db/db';
import { WatchLink, watchCompat, watchLinkSupported } from '@/utils/watchLink';
import type { WatchCompat, WatchWorkReport } from '@/utils/watchLink';
import {
  applyWatchCommand,
  applyWatchMutation,
  createWatchSnapshot,
  createWatchSnapshotV2,
  WATCH_SELECTED_KEY,
  WATCH_EPOCH_KEY,
  WATCH_CONTROL_KEY,
} from './sessionSync';
import type { WorkoutSession } from '@/types';
import { heartRateSchema, packet } from './protocol';
import type {
  ControlV2,
  HeartRateSample,
  WatchSnapshot,
  WatchSnapshotV2,
  WorkPacket,
} from './protocol';
import { watchRecoveryActions } from './recovery';
import { openReviews } from './reviews';
import { closeCoordinatedRest } from './restCoordinator';
import { recordJsDiagnostic } from './diagnostics';

export interface WatchSelection {
  sessionId: string;
  epoch: string;
  snapshotId: string;
  revision?: number;
  confirmed?: boolean;
  owner?: 'watch' | 'pausing' | 'phone' | 'closed';
  controlId?: string;
  offline?: boolean;
  restTransfer?: { id: string; seconds: number };
  /** v2 shared logging; absent on v1 handoffs (legacy ownership). */
  mode?: 'legacy' | 'shared';
  /** Revision, open reviews and freeze of the last shared snapshot. */
  digest?: string;
  freeze?: {
    id: string;
    reason: 'finish' | 'switch';
    controlId: string;
    phase: 'freezing' | 'frozen';
    /** Phone wall ms when the freeze was sent; absent on early 1.0.6 builds. */
    since?: number;
  } | null;
}

export class WatchUnavailableError extends Error {}
/** The finish barrier ran out of time; the watch may still answer later. */
export class WatchTimeoutError extends WatchUnavailableError {}
export class WatchReviewRequiredError extends Error {
  constructor(
    message: string,
    readonly freezeId = '',
  ) {
    super(message);
  }
}

const REVIEW_BEFORE_FINISH =
  'Review the saved watch actions in Galaxy Watch before completing this workout.';

/** A shared-mode selection that is still live (optionally for one session). */
export function isSharedSelection(
  selected: WatchSelection | undefined,
  sessionId?: string,
): boolean {
  return (
    selected?.mode === 'shared' &&
    selected.owner !== 'closed' &&
    (!sessionId || selected.sessionId === sessionId)
  );
}

/** A v1 handoff where the watch still owns logging, so phone edits are locked. */
export function legacyWatchOwns(
  selected: WatchSelection | undefined,
  sessionId: string | undefined,
): boolean {
  return (
    !!selected &&
    !!sessionId &&
    selected.sessionId === sessionId &&
    selected.mode !== 'shared' &&
    (!selected.owner || selected.owner === 'watch' || selected.owner === 'pausing')
  );
}

let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => {});
  return result;
}
let draining: Promise<void> | null = null;
export async function watchSelection(): Promise<WatchSelection | undefined> {
  return (await db.meta.get(WATCH_SELECTED_KEY))?.value as WatchSelection | undefined;
}

/** Every selection write: a closed selection never keeps a freeze or the offline override. */
async function putSelection(selection: WatchSelection): Promise<WatchSelection> {
  const value =
    selection.owner === 'closed' ? { ...selection, freeze: null, offline: false } : selection;
  await db.meta.put({ key: WATCH_SELECTED_KEY, value });
  return value;
}

/**
 * Re-reads the stored selection and merges `patch` into it. Work that awaited native
 * calls since its own read cannot write back an older freeze, offline flag or owner.
 */
async function patchSelection(
  base: Pick<WatchSelection, 'sessionId' | 'epoch'>,
  patch: Partial<WatchSelection>,
): Promise<WatchSelection | undefined> {
  return db.transaction('rw', db.meta, async () => {
    const fresh = await watchSelection();
    if (!fresh || fresh.sessionId !== base.sessionId || fresh.epoch !== base.epoch)
      return undefined;
    return putSelection({ ...fresh, ...patch });
  });
}
async function nextControlRevision(): Promise<number> {
  return db.transaction('rw', db.meta, async () => {
    const value = Number((await db.meta.get(WATCH_CONTROL_KEY))?.value ?? 0) + 1;
    await db.meta.put({ key: WATCH_CONTROL_KEY, value });
    return value;
  });
}
async function sendControl(
  epoch: string,
  sessionId: string,
  owner: 'phone' | 'closed',
): Promise<string> {
  const controlRevision = await nextControlRevision();
  const message = packet('control', { epoch, sessionId, owner, controlRevision });
  await WatchLink.controlWorkout({ packet: message });
  return message.id;
}

async function sendControlV2(
  epoch: string,
  sessionId: string,
  action: ControlV2['action'],
  freezeId: string | null,
  reason: ControlV2['reason'],
): Promise<string> {
  const controlRevision = await nextControlRevision();
  const body: ControlV2 = { epoch, sessionId, controlRevision, action, freezeId, reason };
  const message = packet('control', body, crypto.randomUUID(), 2);
  await WatchLink.controlWorkout({ packet: message });
  return message.id;
}

let phoneInfo: Promise<WatchSnapshotV2['phone']> | undefined;
/** Native build number when available; the package version otherwise. */
function phoneVersion(): Promise<WatchSnapshotV2['phone']> {
  phoneInfo ??= (async () => {
    try {
      const { App } = await import('@capacitor/app');
      const info = await App.getInfo();
      const code = Number(info.build);
      return {
        versionName: info.version.slice(0, 20),
        versionCode: Number.isSafeInteger(code) && code > 0 ? code : 1,
      };
    } catch {
      return { versionName: appVersion.slice(0, 20), versionCode: 1 };
    }
  })();
  return phoneInfo;
}

const digestOf = (revision: number, reviewIds: string[], freezeId: string | null | undefined) =>
  `${revision}|${reviewIds.join(',')}|${freezeId ?? ''}`;

/** What the next snapshot would carry; compared with what the last one did carry. */
async function sharedDigest(sessionId: string, freezeId: string | null | undefined) {
  const session = await db.sessions.get(sessionId);
  // Snapshots carry at most 50 reviews, oldest first.
  const reviews = (await openReviews(sessionId)).slice(0, 50).map((review) => review.id);
  return digestOf(session?.syncRevision ?? 0, reviews, freezeId);
}

const PUBLISH_INTERVAL_MS = 1000;
const PUBLISH_MAX_BACKOFF_MS = 30_000;
/** Last shared publish attempt per session; failures back off 1 s → 30 s, success resets. */
const sharedPublish = new Map<string, { at: number; failures: number }>();
const publishWait = (failures: number) =>
  failures
    ? Math.min(PUBLISH_MAX_BACKOFF_MS, PUBLISH_INTERVAL_MS * 2 ** (failures - 1))
    : PUBLISH_INTERVAL_MS;
/** Change-driven publishes: at most once per second, and backing off after failures. */
function publishDue(sessionId: string): boolean {
  const last = sharedPublish.get(sessionId);
  return !last || Date.now() - last.at >= publishWait(last.failures);
}

/** Retries of snapshots the watch refused as stale, per session; an accepted one resets them. */
const staleRetries = new Map<string, { at: number; count: number }>();

async function publishShared(
  sessionId: string,
  freeze: WatchSelection['freeze'],
): Promise<{ id: string; snapshot: WatchSnapshotV2; digest: string }> {
  const failures = sharedPublish.get(sessionId)?.failures ?? 0;
  // Recorded before the attempt, so a publish that hangs is not retried meanwhile.
  sharedPublish.set(sessionId, { at: Date.now(), failures });
  let snapshot: WatchSnapshotV2;
  let message: WorkPacket;
  try {
    snapshot = await createWatchSnapshotV2(sessionId, {
      freeze: freeze ? { id: freeze.id, reason: freeze.reason } : null,
      phone: await phoneVersion(),
      // Phase 4 step extensions. The native publish strips them again for a watch whose hello
      // does not list protocol 3, so an older v2 watch never sees an unknown key.
      extended: true,
    });
    message = packet('snapshot', snapshot, crypto.randomUUID(), 2);
    await WatchLink.publishWorkout({ packet: message });
  } catch (error) {
    sharedPublish.set(sessionId, { at: Date.now(), failures: failures + 1 });
    void recordJsDiagnostic('js.publish.failed', {
      sessionId,
      data: {
        failures: failures + 1,
        retryMs: publishWait(failures + 1),
        error: String(error).slice(0, 160),
      },
    });
    throw error;
  }
  sharedPublish.set(sessionId, { at: Date.now(), failures: 0 });
  if (failures) void recordJsDiagnostic('js.publish.recovered', { sessionId, data: { failures } });
  // From the snapshot itself: an edit committed while publishing still differs and republishes.
  const digest = digestOf(
    snapshot.revision,
    snapshot.reviews.map((review) => review.id),
    snapshot.freeze?.id,
  );
  return { id: message.id, snapshot, digest };
}

/** Starts or replaces the shared selection with a fresh, higher-control snapshot. */
async function selectShared(sessionId: string): Promise<string> {
  await nextControlRevision();
  const published = await publishShared(sessionId, null);
  await putSelection({
    sessionId,
    epoch: published.snapshot.epoch,
    snapshotId: published.id,
    revision: published.snapshot.revision,
    confirmed: false,
    offline: false,
    mode: 'shared',
    digest: published.digest,
    freeze: null,
  });
  return published.id;
}

/** v1 commands and v2 mutations share one per-device sequence; import them in order. */
function sequenceOrder(
  a: WatchWorkReport['inbox'][number],
  b: WatchWorkReport['inbox'][number],
): number {
  const key = (row: WatchWorkReport['inbox'][number]) => {
    const body = row.packet.body as { deviceId?: unknown; sequence?: unknown } | null;
    return typeof body?.deviceId === 'string' && Number.isSafeInteger(body.sequence)
      ? { deviceId: body.deviceId, sequence: body.sequence as number }
      : null;
  };
  const x = key(a);
  const y = key(b);
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  return x.deviceId.localeCompare(y.deviceId) || x.sequence - y.sequence;
}

/** Native inbox receipt is separate from this canonical IndexedDB commit. */
export function reconcileWatchInbox(): Promise<void> {
  if (!watchLinkSupported()) return Promise.resolve();
  if (draining) return draining;
  draining = serialized(async () => {
    const report = await WatchLink.inspectWorkout();
    for (const row of [...report.inbox].sort(sequenceOrder)) {
      if (row.packet.version === 2 && row.packet.type === 'mutation') {
        const result = await applyWatchMutation(row.packet.id, row.packet.body);
        if (result.state === 'deferred') continue;
        await WatchLink.completeWorkoutCommand({
          peer: row.peer,
          packet: packet('result', result, row.packet.id, 2),
        });
        continue;
      }
      const result = await applyWatchCommand(row.packet.id, row.packet.body);
      if (result.state === 'deferred') continue;
      await WatchLink.completeWorkoutCommand({
        peer: row.peer,
        packet: packet('result', result, row.packet.id),
      });
    }
    const selected = await watchSelection();
    const epoch = (await db.meta.get(WATCH_EPOCH_KEY))?.value;
    const published = report.published;
    if (published) {
      const body = published.body as WatchSnapshot;
      const session = await db.sessions.get(body.sessionId);
      const invalidKey = `watch:invalidated:${published.id}`;
      if (
        (!session || session.status !== 'inProgress' || body.epoch !== epoch) &&
        !(await db.meta.get(invalidKey))
      ) {
        const alreadyClosed =
          selected?.owner === 'closed' &&
          selected.sessionId === body.sessionId &&
          selected.epoch === body.epoch;
        const reason =
          body.epoch !== epoch
            ? 'restored'
            : session?.status === 'completed'
              ? 'completed'
              : 'removed';
        if (alreadyClosed) {
          /* completeFinish queued the closure already. */
        } else if (published.version === 2) {
          await sendControlV2(body.epoch, body.sessionId, 'closed', null, reason);
          // Finished in another tab, deleted or restored: its rest can never resume.
          await closeCoordinatedRest(body.sessionId, reason === 'completed' ? 'finish' : reason);
        } else await sendControl(body.epoch, body.sessionId, 'closed');
        await db.meta.put({ key: invalidKey, value: true });
        if (
          selected?.snapshotId === published.id ||
          (selected?.sessionId === body.sessionId && selected.epoch === body.epoch)
        ) {
          // Re-read: completeFinish may have changed it while the closure was sent.
          await patchSelection(selected!, { owner: 'closed' });
        }
      }
    }
    if (selected && isSharedSelection(selected) && selected.epoch === epoch)
      await refreshShared(selected, report);
    else if (
      report.compat?.sharedMode &&
      selected &&
      selected.epoch === epoch &&
      (!selected.owner || selected.owner === 'watch')
    ) {
      // A v2 hello arrived while the watch held a v1 handoff: upgrade the same session.
      const session = await db.sessions.get(selected.sessionId);
      if (session?.status === 'inProgress')
        await selectShared(selected.sessionId).catch((error: unknown) =>
          console.warn('[watch] shared upgrade waits for reconnect', error),
        );
    } else if (
      selected &&
      selected.epoch === epoch &&
      (!selected.owner || selected.owner === 'watch')
    ) {
      if (
        report.confirmation?.id === selected.snapshotId &&
        report.confirmation.body.state === 'received'
      ) {
        selected.confirmed = true;
        await patchSelection(selected, { confirmed: true });
      }
      const session = await db.sessions.get(selected.sessionId);
      if (
        selected.confirmed &&
        session?.status === 'inProgress' &&
        (session.syncRevision ?? 0) !== (selected.revision ?? -1)
      ) {
        try {
          const snapshot = await createWatchSnapshot(session.id);
          await WatchLink.publishWorkout({ packet: packet('snapshot', snapshot) });
          await patchSelection(selected, { revision: snapshot.revision });
        } catch (error) {
          console.warn('[watch] snapshot refresh waits for reconnect', error);
        }
      }
    }
    await WatchLink.flushWorkout();
  }).finally(() => {
    draining = null;
  });
  return draining;
}

export async function sendWorkoutToWatch(sessionId: string): Promise<string> {
  if (!watchLinkSupported())
    throw new Error('Update the Android phone app to enable the watch connection.');
  await reconcileWatchInbox();
  if ((await watchCompat())?.sharedMode) {
    const selected = await watchSelection();
    if (selected && isSharedSelection(selected) && selected.sessionId !== sessionId)
      return switchWatchWorkout(sessionId);
    return serialized(() => selectShared(sessionId));
  }
  return serialized(async () => {
    const selected = await watchSelection();
    if (
      selected &&
      selected.sessionId !== sessionId &&
      selected.owner !== 'phone' &&
      selected.owner !== 'closed'
    )
      throw new Error(
        'Take control of the previous workout on the phone before switching the watch.',
      );
    await nextControlRevision();
    const snapshot = await createWatchSnapshot(sessionId);
    const message = packet('snapshot', snapshot);
    await WatchLink.publishWorkout({ packet: message });
    await putSelection({
      sessionId,
      epoch: snapshot.epoch,
      snapshotId: message.id,
      revision: snapshot.revision,
      confirmed: false,
      owner: 'watch',
      offline: false,
    });
    return message.id;
  });
}

/** Freeze wrist mutations first, then drain through the watch's durable sequence checkpoint. */
export async function takePhoneControl(sessionId: string): Promise<void> {
  if (!watchLinkSupported()) return;
  await reconcileWatchInbox();
  const request = await serialized(async () => {
    const selected = await watchSelection();
    if (
      !selected ||
      selected.sessionId !== sessionId ||
      selected.owner === 'closed' ||
      selected.epoch !== (await db.meta.get(WATCH_EPOCH_KEY))?.value
    )
      return undefined;
    if (selected.owner === 'phone' && !selected.offline) return undefined;
    if (selected.owner === 'pausing' && selected.controlId) return selected;
    const controlId = await sendControl(selected.epoch, sessionId, 'phone');
    return putSelection({ ...selected, owner: 'pausing', controlId });
  });
  if (!request) return;
  for (let i = 0; i < 16; i++) {
    await reconcileWatchInbox();
    const report = await WatchLink.inspectWorkout();
    const ack = report.controlConfirmation;
    if (
      ack &&
      ack.id === request.controlId &&
      ack.body.state === 'received' &&
      ack.body.deviceId &&
      Number.isSafeInteger(ack.body.sequence)
    ) {
      const last = Number(
        (await db.meta.get(`watch:sequence:${request.epoch}:${ack.body.deviceId}`))?.value ?? 0,
      );
      if (last >= ack.body.sequence!) {
        await serialized(async () => {
          const current = await watchSelection();
          if (!current || current.controlId !== request.controlId)
            throw new Error('Watch control changed. Retry.');
          await putSelection({
            ...current,
            owner: 'phone',
            offline: false,
            restTransfer:
              ack.body.restRemainingMs && ack.body.restRemainingMs > 0
                ? { id: ack.id, seconds: Math.ceil(ack.body.restRemainingMs / 1000) }
                : undefined,
          });
        });
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new WatchUnavailableError(
    'The watch has not confirmed that all saved sets reached the phone. Open Ironpath on the watch and retry.',
  );
}

/** Explicit offline override never claims an exclusive lock or discards later arrivals. */
export async function allowOfflinePhoneControl(sessionId: string): Promise<void> {
  await serialized(async () => {
    const selected = await watchSelection();
    if (selected?.sessionId === sessionId)
      await putSelection(
        isSharedSelection(selected)
          ? { ...selected, offline: true }
          : { ...selected, owner: 'phone', offline: true },
      );
  });
}

export async function prepareWatchFinish(sessionId: string): Promise<void> {
  await takePhoneControl(sessionId);
  if ((await watchRecoveryActions(sessionId)).length)
    throw new WatchReviewRequiredError(REVIEW_BEFORE_FINISH);
}

/** The old wrist alert is already cancelled; resuming the paused remainder is explicit. */
export async function consumeTransferredRest(
  sessionId: string,
  transferId: string,
): Promise<number> {
  return serialized(async () => {
    const selected = await watchSelection();
    if (
      selected?.sessionId !== sessionId ||
      selected.owner !== 'phone' ||
      selected.restTransfer?.id !== transferId
    )
      throw new Error('That paused rest is no longer available.');
    const seconds = selected.restTransfer.seconds;
    await putSelection({ ...selected, restTransfer: undefined });
    return seconds;
  });
}

/* ------------------------------------------------------------------ */
/* v2 shared mode (design §1.3, §4)                                    */
/* ------------------------------------------------------------------ */

/** Runs inside reconcile: confirmation, switch retries and change-driven refreshes. */
async function refreshShared(selected: WatchSelection, report: WatchWorkReport): Promise<void> {
  const confirmation = report.confirmation;
  let current = selected;
  if (confirmation?.id === current.snapshotId) {
    if (confirmation.body.state === 'received') {
      staleRetries.delete(current.sessionId);
      if (!current.confirmed) {
        current = { ...current, confirmed: true };
        await patchSelection(current, { confirmed: true });
      }
    } else if (confirmation.body.state === 'rejected' && confirmation.body.code === 'stale') {
      // The watch holds a newer handoff than this phone remembers: take over with a higher
      // control revision. Backed off, so a watch that keeps refusing is not flooded.
      const retry = staleRetries.get(current.sessionId) ?? { at: 0, count: 0 };
      if (barriers || Date.now() - retry.at < publishWait(retry.count)) return;
      if ((await db.sessions.get(current.sessionId))?.status !== 'inProgress') return;
      staleRetries.set(current.sessionId, { at: Date.now(), count: retry.count + 1 });
      try {
        await nextControlRevision();
        const published = await publishShared(current.sessionId, current.freeze);
        await patchSelection(current, {
          snapshotId: published.id,
          revision: published.snapshot.revision,
          digest: published.digest,
        });
      } catch (error) {
        console.warn('[watch] refused snapshot waits for reconnect', error);
      }
      return;
    } else if (confirmation.body.state === 'rejected' && confirmation.body.code === 'pending') {
      // The watch still holds unimported work from the previous session; retry.
      if (barriers || !publishDue(current.sessionId)) return;
      try {
        const published = await publishShared(current.sessionId, current.freeze);
        await patchSelection(current, { snapshotId: published.id, digest: published.digest });
      } catch (error) {
        console.warn('[watch] switch retry waits for reconnect', error);
      }
      return;
    }
  }
  const session = await db.sessions.get(current.sessionId);
  if (!current.confirmed || session?.status !== 'inProgress') return;
  // The barrier reconciles every step to import; it does not need a snapshot each time.
  if (barriers) return;
  if ((await sharedDigest(current.sessionId, current.freeze?.id)) === current.digest) return;
  // Snapshots replace each other in the outbox; publish at most once per second, less after failures.
  if (!publishDue(current.sessionId)) return;
  try {
    const published = await publishShared(current.sessionId, current.freeze);
    // The id too, so a refusal of this refresh is recognised above.
    await patchSelection(current, {
      snapshotId: published.id,
      revision: published.snapshot.revision,
      digest: published.digest,
    });
  } catch (error) {
    console.warn('[watch] snapshot refresh waits for reconnect', error);
  }
}

const BARRIER_STEP_MS = 500;
/** Hard cap on a freeze barrier, so Finish always reaches the offline confirm promptly. */
export const FINISH_TIMEOUT_MS = 10_000;
/** A stored freeze older than this may have lost its native ACK; send a fresh one. */
const FREEZE_REUSE_MS = 60_000;
/** Switches running in this JS context; their freeze is not stale. */
let switching = 0;
/** Freeze barriers running in this JS context; they suppress snapshot republishing. */
let barriers = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const UNCONFIRMED =
  'The watch has not confirmed that all saved sets reached the phone. Open Ironpath on the watch and retry.';

/**
 * Freezes watch mutations, then imports through the sequence the watch reported when
 * it froze. Returns null when the session is not in shared mode.
 */
async function freezeAndDrain(
  sessionId: string,
  reason: 'finish' | 'switch',
  timeoutMs = FINISH_TIMEOUT_MS,
): Promise<NonNullable<WatchSelection['freeze']> | null> {
  const deadline = Date.now() + timeoutMs;
  barriers++;
  try {
    return await drainThroughFreeze(
      sessionId,
      reason,
      deadline,
      Math.ceil(timeoutMs / BARRIER_STEP_MS),
    );
  } finally {
    barriers--;
  }
}

async function drainThroughFreeze(
  sessionId: string,
  reason: 'finish' | 'switch',
  deadline: number,
  attempts: number,
): Promise<NonNullable<WatchSelection['freeze']> | null> {
  await reconcileWatchInbox();
  const request = await serialized(async () => {
    const selected = await watchSelection();
    if (!selected || !isSharedSelection(selected, sessionId)) return null;
    if (selected.epoch !== (await watchEpochValue())) return null;
    const stored = selected.freeze;
    if (stored?.reason === reason) {
      const age = Date.now() - (stored.since ?? 0);
      // A retry right after a timeout keeps its freeze; a leftover one may have lost its ACK.
      if (age <= FREEZE_REUSE_MS) return stored;
      void recordJsDiagnostic('js.freeze.renewed', {
        sessionId,
        data: { reason, ageS: Math.round(age / 1000) },
      });
    }
    const id = crypto.randomUUID();
    const controlId = await sendControlV2(selected.epoch, sessionId, 'freeze', id, reason);
    const freeze = { id, reason, controlId, phase: 'freezing' as const, since: Date.now() };
    await putSelection({ ...selected, freeze });
    return freeze;
  });
  if (!request) return null;
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    await reconcileWatchInbox();
    const ack = (await WatchLink.inspectWorkout()).controlConfirmation;
    if (ack?.id === request.controlId && ack.body.state === 'rejected')
      throw new WatchUnavailableError(ack.body.reason || UNCONFIRMED);
    if (
      ack?.id === request.controlId &&
      ack.body.state === 'received' &&
      ack.body.deviceId &&
      Number.isSafeInteger(ack.body.sequence) &&
      (ack.body.freezeId == null || ack.body.freezeId === request.id)
    ) {
      const epoch = await watchEpochValue();
      const last = Number(
        (await db.meta.get(`watch:sequence:${epoch}:${ack.body.deviceId}`))?.value ?? 0,
      );
      if (last >= ack.body.sequence!) {
        const frozen = { ...request, phase: 'frozen' as const };
        await serialized(async () => {
          const current = await watchSelection();
          if (current?.freeze?.id !== request.id) throw new Error('Watch sync changed. Retry.');
          await putSelection({ ...current, freeze: frozen });
        });
        return frozen;
      }
    }
    await sleep(BARRIER_STEP_MS);
  }
  throw new WatchTimeoutError(UNCONFIRMED);
}

/** Rejects with WatchTimeoutError after `ms`; the abandoned work settles on its own. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WatchTimeoutError(UNCONFIRMED)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * A freeze left by a closed or crashed screen keeps the watch frozen. On startup and
 * on opening a workout: drop a freeze kept by a closed selection, close a workout that
 * was completed before its closure was queued, release a finish freeze for the opened
 * workout (unless finishing, or an offline finish younger than the barrier) and any
 * switch freeze older than the barrier with no switch running.
 */
export async function releaseStaleFreeze(openSessionId: string, finishing = false): Promise<void> {
  const selected = await watchSelection();
  if (!selected) return;
  if (selected.owner === 'closed') {
    if (!selected.freeze && !selected.offline) return;
    await serialized(() => patchSelection(selected, {}));
    void recordJsDiagnostic('js.freeze.stale', {
      sessionId: selected.sessionId,
      data: { cleared: 'closed', freezeId: selected.freeze?.id ?? null },
    });
    return;
  }
  if (!isSharedSelection(selected) || !selected.freeze) return;
  const { freeze } = selected;
  const age = Date.now() - (freeze.since ?? 0);
  if (!finishing && (await db.sessions.get(selected.sessionId))?.status === 'completed') {
    // Completed, but the app died before completeFinish queued the closure.
    void recordJsDiagnostic('js.freeze.stale', {
      sessionId: selected.sessionId,
      data: { cleared: 'completed', reason: freeze.reason, ageS: Math.round(age / 1000) },
    });
    await completeFinish(selected.sessionId);
    return;
  }
  const stale =
    freeze.reason === 'finish'
      ? selected.sessionId === openSessionId &&
        !finishing &&
        (!selected.offline || age > FINISH_TIMEOUT_MS)
      : switching === 0 && age > FINISH_TIMEOUT_MS;
  if (!stale) return;
  void recordJsDiagnostic('js.freeze.stale', {
    sessionId: selected.sessionId,
    data: {
      cleared: 'released',
      reason: freeze.reason,
      offline: !!selected.offline,
      ageS: Math.round(age / 1000),
    },
  });
  await cancelFinish(selected.sessionId, freeze.id);
}

async function watchEpochValue(): Promise<unknown> {
  return (await db.meta.get(WATCH_EPOCH_KEY))?.value;
}

/**
 * Finish barrier: freeze both screens, import through the watch checkpoint and refuse
 * while reviews are open. Legacy handoffs use the v1 pause unchanged.
 */
export async function beginFinish(
  sessionId: string,
  timeoutMs = FINISH_TIMEOUT_MS,
): Promise<{ freezeId: string; checkpointImported: true }> {
  if (!watchLinkSupported()) {
    await prepareWatchFinish(sessionId);
    return { freezeId: '', checkpointImported: true };
  }
  // Any native call can stall on the shared plugin thread; the confirm must still appear.
  // The barrier stops itself at `timeoutMs`; the race only ends a stalled call.
  return withDeadline(finishBarrier(sessionId, timeoutMs), timeoutMs + BARRIER_STEP_MS);
}

async function finishBarrier(
  sessionId: string,
  timeoutMs: number,
): Promise<{ freezeId: string; checkpointImported: true }> {
  if (!isSharedSelection(await watchSelection(), sessionId)) {
    await prepareWatchFinish(sessionId);
    return { freezeId: '', checkpointImported: true };
  }
  const freeze = await freezeAndDrain(sessionId, 'finish', timeoutMs);
  if (!freeze) {
    await prepareWatchFinish(sessionId);
    return { freezeId: '', checkpointImported: true };
  }
  if ((await watchRecoveryActions(sessionId)).length)
    throw new WatchReviewRequiredError(REVIEW_BEFORE_FINISH, freeze.id);
  return { freezeId: freeze.id, checkpointImported: true };
}

/** Restores shared editing. An empty `freezeId` cancels whatever freeze is pending. */
export async function cancelFinish(sessionId: string, freezeId: string): Promise<void> {
  if (!watchLinkSupported()) return;
  await serialized(async () => {
    const selected = await watchSelection();
    if (
      !selected ||
      !isSharedSelection(selected, sessionId) ||
      !selected.freeze ||
      (freezeId && selected.freeze.id !== freezeId)
    )
      return;
    await sendControlV2(
      selected.epoch,
      sessionId,
      'unfreeze',
      selected.freeze.id,
      selected.freeze.reason,
    );
    await putSelection({ ...selected, freeze: null, offline: false });
  });
  await WatchLink.flushWorkout().catch(() => {});
}

/** After completeSession: queue `closed` for the watch and end the shared rest. */
export async function completeFinish(sessionId: string): Promise<void> {
  await closeCoordinatedRest(sessionId, 'finish');
  if (!watchLinkSupported()) return;
  await serialized(async () => {
    const selected = await watchSelection();
    if (!selected || selected.sessionId !== sessionId) return;
    // A reconcile may have closed it first; older builds kept the freeze there.
    if (selected.owner === 'closed') {
      if (selected.freeze || selected.offline) await patchSelection(selected, {});
      return;
    }
    if (!isSharedSelection(selected, sessionId)) return;
    await sendControlV2(selected.epoch, sessionId, 'closed', null, 'completed');
    await putSelection({ ...selected, owner: 'closed' });
  });
  await WatchLink.flushWorkout().catch(() => {});
}

/**
 * Drains the previous shared workout, ends its rest and selects another one. Reviews
 * stay retained; a watch that still holds work refuses with `pending` and the next
 * reconcile republishes.
 */
export async function switchWatchWorkout(sessionId: string): Promise<string> {
  switching++;
  try {
    return await switchSelection(sessionId);
  } finally {
    switching--;
  }
}

async function switchSelection(sessionId: string): Promise<string> {
  const selected = await watchSelection();
  if (selected && isSharedSelection(selected) && selected.sessionId !== sessionId) {
    const previous = await db.sessions.get(selected.sessionId);
    if (previous?.status === 'inProgress') {
      await freezeAndDrain(selected.sessionId, 'switch').catch((error: unknown) => {
        if (!(error instanceof WatchUnavailableError)) throw error;
      });
    }
    // The previous workout stays in progress: cancel its rest without closing it.
    await closeCoordinatedRest(selected.sessionId, 'switch');
  }
  return serialized(() => selectShared(sessionId));
}

/* ------------------------------------------------------------------ */
/* Auto-send (plan/galaxy-watch-auto-send.md)                          */
/* ------------------------------------------------------------------ */

export type AutoSendTrigger = 'open' | 'reconnect' | 'resume';
export type AutoSendSkip =
  | 'unsupported'
  | 'disabled'
  | 'notInProgress'
  | 'noWatch'
  | 'unreachable'
  | 'notShared'
  | 'alreadyOnWatch'
  | 'otherWorkout'
  | 'closedOnWatch'
  | 'busy';
export type AutoSendResult =
  | { state: 'sent'; snapshotId: string }
  | { state: 'skipped'; reason: AutoSendSkip }
  | { state: 'failed'; error: string };

let autoSending: { sessionId: string; result: Promise<AutoSendResult> } | null = null;
/** Last outcome per session, for the Galaxy Watch card. */
const autoSendResults = new Map<string, AutoSendResult>();
const autoSendListeners = new Set<() => void>();

export function autoSendStatus(sessionId: string): AutoSendResult | undefined {
  return autoSendResults.get(sessionId);
}
export function subscribeAutoSend(listener: () => void): () => void {
  autoSendListeners.add(listener);
  return () => autoSendListeners.delete(listener);
}

/** Why auto-send must not run now, or null to send. Never switches away from another unfinished workout. */
async function autoSendSkip(sessionId: string): Promise<AutoSendSkip | null> {
  if ((await db.settings.get(SETTINGS_ID))?.autoSendToWatch === false) return 'disabled';
  if ((await db.sessions.get(sessionId))?.status !== 'inProgress') return 'notInProgress';
  const compat = await watchCompat();
  if (!compat?.peer || compat.reason === 'noWatch' || compat.reason === 'multipleWatches')
    return 'noWatch';
  if (!compat.peer.reachable) return 'unreachable';
  if (!compat.sharedMode) return 'notShared';
  const selected = await watchSelection();
  if (!selected || selected.epoch !== (await watchEpochValue())) return null;
  if (selected.sessionId === sessionId) {
    if (selected.owner === 'closed') return 'closedOnWatch';
    // Shared already, or a v1 handoff that reconcile upgrades to shared on its own.
    if (isSharedSelection(selected) || !selected.owner || selected.owner === 'watch')
      return 'alreadyOnWatch';
    return null;
  }
  if (selected.owner === 'closed') return null;
  const other = await db.sessions.get(selected.sessionId);
  return other?.status === 'inProgress' ? 'otherWorkout' : null;
}

async function runAutoSend(sessionId: string): Promise<AutoSendResult> {
  try {
    const skip = await autoSendSkip(sessionId);
    if (skip) return { state: 'skipped', reason: skip };
    return { state: 'sent', snapshotId: await sendWorkoutToWatch(sessionId) };
  } catch (error) {
    return { state: 'failed', error: String(error).slice(0, 160) };
  }
}

/**
 * Sends an in-progress workout to the one connected v2 watch without a tap, reusing
 * the manual send. Never prompts or throws; a no-op when the watch already shows it,
 * and it never replaces a different unfinished workout on the watch (the button
 * stays for that). Records `js.autoSend`.
 */
export function autoSendToWatch(
  sessionId: string,
  trigger: AutoSendTrigger = 'open',
): Promise<AutoSendResult> {
  if (!watchLinkSupported())
    return Promise.resolve({ state: 'skipped', reason: 'unsupported' } as const);
  if (autoSending) {
    if (autoSending.sessionId === sessionId) return autoSending.result;
    return Promise.resolve({ state: 'skipped', reason: 'busy' } as const);
  }
  const started = Date.now();
  const result = runAutoSend(sessionId).then((outcome) => {
    autoSendResults.set(sessionId, outcome);
    autoSendListeners.forEach((listener) => listener());
    void recordJsDiagnostic('js.autoSend', {
      sessionId,
      data: {
        trigger,
        result: outcome.state,
        ...(outcome.state === 'skipped' ? { reason: outcome.reason } : {}),
        ...(outcome.state === 'failed' ? { error: outcome.error } : {}),
        ms: Date.now() - started,
      },
    });
    return outcome;
  });
  autoSending = { sessionId, result };
  void result.finally(() => {
    if (autoSending?.result === result) autoSending = null;
  });
  return result;
}

export interface PhoneWatchStatus {
  link: 'off' | 'legacy' | 'updateRequired' | 'offline' | 'shared';
  sync: 'synced' | 'savedOnWatch' | 'waitingForPhone' | 'needsReview';
  pendingOnWatch: number;
  inbox: number;
  reviews: number;
  peer: { versionName: string | null; protocols: number[] | null } | null;
  lastWatchStatusAt: number | null;
}

function linkState(compat: WatchCompat | null): PhoneWatchStatus['link'] {
  if (!compat) return 'legacy';
  if (compat.reason === 'noWatch' || compat.reason === 'multipleWatches' || !compat.peer)
    return 'off';
  if (!compat.peer.reachable) return 'offline';
  if (compat.reason === 'watchUpdateRequired') return 'updateRequired';
  return compat.sharedMode ? 'shared' : 'legacy';
}

/** What the phone knows about the watch, by priority (design §6.2 "Phone status"). */
export async function watchSyncStatus(sessionId?: string): Promise<PhoneWatchStatus> {
  const reviews = (await watchRecoveryActions(sessionId)).length;
  const supported = watchLinkSupported();
  const [compat, report] = supported
    ? await Promise.all([watchCompat(), WatchLink.inspectWorkout().catch(() => null)])
    : [null, null];
  const status = report?.watchStatus ?? null;
  const pendingOnWatch = status ? status.pendingMutations + status.pendingRestOps : 0;
  const inbox = report?.inbox.length ?? 0;
  return {
    link: supported ? linkState(compat) : 'off',
    sync: reviews
      ? 'needsReview'
      : inbox
        ? 'waitingForPhone'
        : pendingOnWatch
          ? 'savedOnWatch'
          : 'synced',
    pendingOnWatch,
    inbox,
    reviews,
    peer: compat?.peer
      ? { versionName: compat.peer.versionName, protocols: compat.peer.protocols }
      : null,
    lastWatchStatusAt: status?.measuredAtWall ?? null,
  };
}

/** A live sample older than this is shown as "no signal". */
export const WATCH_HEART_RATE_STALE_MS = 15_000;

export interface WatchHeartRate extends HeartRateSample {
  /** Phone wall ms when the sample arrived. */
  receivedAtWall: number;
  /** True while the sample is recent enough to display as live. */
  live: boolean;
}

/**
 * The latest heart-rate sample streamed by the watch (protocol 3, phone 1.2.0+ native), or null.
 * Optionally limited to one session/set. Manual entry stays the fallback when this is null.
 */
export async function watchHeartRate(
  sessionId?: string,
  setId?: string,
  now = Date.now(),
): Promise<WatchHeartRate | null> {
  if (!watchLinkSupported()) return null;
  let report: unknown;
  try {
    report = await WatchLink.inspectWorkout();
  } catch {
    return null;
  }
  return parseWatchHeartRate(report, sessionId, setId, now);
}

/** Pure part of {@link watchHeartRate}: reads `inspect().heartRate` ({sample, receivedAtWall}). */
export function parseWatchHeartRate(
  report: unknown,
  sessionId?: string,
  setId?: string,
  now = Date.now(),
): WatchHeartRate | null {
  const row = (report as { heartRate?: { sample?: unknown; receivedAtWall?: unknown } } | null)
    ?.heartRate;
  if (!row || typeof row.receivedAtWall !== 'number') return null;
  const parsed = heartRateSchema.safeParse(row.sample);
  if (!parsed.success) return null;
  const sample = parsed.data;
  if (sessionId && sample.sessionId !== sessionId) return null;
  if (setId && sample.setId !== setId) return null;
  return {
    ...sample,
    receivedAtWall: row.receivedAtWall,
    live: now - row.receivedAtWall <= WATCH_HEART_RATE_STALE_MS && sample.bpm != null,
  };
}

/** One logged watch bpm reading for a set (ISO time). */
export interface WatchHeartRateLogSample {
  setId: string | null;
  time: string;
  bpm: number;
}

/**
 * Every bpm reading the phone's native layer logged for this session (protocol 3), oldest
 * first; [] off-device or when nothing was streamed. Unlike {@link watchHeartRate} this does
 * not depend on the WebView being awake during the walk.
 */
export async function watchHeartRateLog(sessionId: string): Promise<WatchHeartRateLogSample[]> {
  if (!watchLinkSupported()) return [];
  try {
    return parseWatchHeartRateLog(await WatchLink.inspectWorkout(), sessionId);
  } catch {
    return [];
  }
}

/** Pure part of {@link watchHeartRateLog}: reads `inspect().heartRateLog` ({sessionId, samples}). */
export function parseWatchHeartRateLog(
  report: unknown,
  sessionId: string,
): WatchHeartRateLogSample[] {
  const log = (report as { heartRateLog?: { sessionId?: unknown; samples?: unknown } } | null)
    ?.heartRateLog;
  if (!log || log.sessionId !== sessionId || !Array.isArray(log.samples)) return [];
  const out: WatchHeartRateLogSample[] = [];
  for (const row of log.samples as { t?: unknown; bpm?: unknown; setId?: unknown }[]) {
    if (typeof row?.t !== 'number' || typeof row.bpm !== 'number') continue;
    if (!(row.t > 0) || !(row.bpm > 0 && row.bpm <= 300)) continue;
    out.push({
      setId: typeof row.setId === 'string' ? row.setId : null,
      time: new Date(row.t).toISOString(),
      bpm: Math.round(row.bpm),
    });
  }
  return out.sort((a, b) => a.time.localeCompare(b.time));
}

/** Stores each set's logged readings on that set (`heartRateSamples`); other sets are untouched. */
export function withHeartRateSamples<T extends WorkoutSession>(
  session: T,
  log: readonly WatchHeartRateLogSample[],
): T {
  if (!log.length) return session;
  const bySet = new Map<string, { time: string; bpm: number }[]>();
  for (const sample of log) {
    if (!sample.setId) continue;
    const list = bySet.get(sample.setId) ?? [];
    list.push({ time: sample.time, bpm: sample.bpm });
    bySet.set(sample.setId, list);
  }
  if (!bySet.size) return session;
  return {
    ...session,
    results: session.results.map((result) =>
      result.sets.some((set) => set.id && bySet.has(set.id))
        ? {
            ...result,
            sets: result.sets.map((set) =>
              set.id && bySet.has(set.id) ? { ...set, heartRateSamples: bySet.get(set.id) } : set,
            ),
          }
        : result,
    ),
  };
}

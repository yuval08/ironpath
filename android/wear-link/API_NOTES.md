# wear-link API notes (WP1)

Additions to, and precise readings of, `plan/galaxy-watch-sync-v2-design.md` §6.1.2 / §6.4.
Every signature in the design is kept exactly. This file lists only what the design leaves open.

## Build
- Gradle needs JDK 21: `JAVA_HOME=/mnt/stuff/yuval/.jdks/jdk-21.0.11+10`. The system default (JDK 25)
  fails with "Unsupported class file major version 69".

## For WP3 (watch)

### Calling the store
- **`logSet` / `updateSet` arguments.** They accept either the full editor `base`/`draft` or sparse maps.
  - The store sends only the fields whose new value differs from what the user saw.
  - If `expected` lacks a key, the projected value counts as "seen".
  - It throws `SyncError("stale")` only when a sent field's seen value differs from the projection.
  - `completed` in `changes` is ignored: `logSet` always sends `completed: true`, and `updateSet` never sends it.
- **Editor helpers** (additions). You can use them instead of passing raw maps:
  - `EditorRebase.open(actual)` and `EditorRebase.edit(editor, field, value)`.
  - `EditorRebase.expected(editor, complete)` and `EditorRebase.changes(editor, complete)`.

### `SyncError.code` values
- All codes in the design are used.
- Two codes are added: `invalid` (bad arguments, or nothing to update) and `noUndo`.
- `updateSet` and `resolveConflict` in legacy mode throw `legacy`.

### Undo
- `undoLast()` refuses locally with `stale` when the phone changed the set after the original action.
- **Deviation:** the design would send the undo and let the phone create a review. Refusing locally avoids
  creating that review noise.

### Rest
- **Full rest queue.** `logSet` never fails because of the rest-op queue. When 50 rest ops are pending, the
  rest still runs locally and `sync.queueFull` is recorded. `editRest` and `skipRest` throw `queueFull` instead.
- **After `RestRuntime.arm()`.** Call `reportArmed(timerId, localRev, armed, reason, exact)`; when it returns
  true, call `WorkClient.flush`.
  - `reason` should be one of the wire values: ok | notificationsOff | channelOff | exactDenied | serviceFailed.
  - The store substitutes `pendingOps` while local rest ops are unconfirmed.
  - It sends nothing until the phone has assigned the timer a revision. The next `restState` triggers
    `RestEffects.apply` again, so `arm()` then reports again.
  - The store de-duplicates on the wire body (timer, authoritative revision, armed, reason, exact), not on
    `localRev`: a re-arm queues nothing, but a revision the phone just assigned without moving the deadline
    (so `localRev` is unchanged) is always reported. Do not add a caller-side dedupe keyed on `localRev`.
- **`RestEffects.apply(context, view)` on the watch.** `view` is `inspect().rest`, which may be null.
  - It is called after any `restState`.
  - It is also called after work packets that changed the stored rest (a session switch or a `closed` control).
  - It is safe to ignore `view` and re-arm from `inspect()`.

### `inspect()` view
- `inspect()` keeps every v1 key, because the phone bridge uses the same method. The §6.3 keys are added on top.
- `rest` is the §6.3 view and also carries `id`, `active` and `vibrate`.
- `rest.alert.reason` is `"pending"` until `reportArmed` has been called for the current `(id, localRev)`.
- **Destination on the watch:**
  - `watch` when armed and the phone has confirmed this revision (or the phone backup is suppressed or off, or
    the phone is unreachable);
  - `both` when armed but not yet confirmed;
  - `phone` or `none` when not armed (`none` if the phone backup is off).
- `closed.reason` maps the control reasons: `finish` → `completed`, `switch` → `replaced`.
- **Legacy pair key.** For a phone that sends no hello (1.0.5), `peer.updatePairKey` is `"<watchVersion>|legacy"`,
  because a v1 snapshot carries no phone version.
- `workout.steps[i].pending` is true while an unconfirmed local action targets that set.
- `WorkStore.rest()` still returns the raw stored timer record.

## For WP2 (phone TS)

### WatchLink
- **`inspectWorkout()`:**
  - `inbox` contains v1 `command` rows and v2 `mutation` rows, in arrival order. Sort by sequence yourself.
  - `pending` contains the watch's v1 and v2 actions.
  - `watchStatus` is the last watch `status` body plus `receivedAtWall`, or null.
  - `compat` is the same object that `compat()` returns.
- **`completeWorkoutCommand`** takes a v1 result for a command, or a v2 result for a mutation. The result's
  envelope version decides which.
- **`flushWorkout`** also sends a hello when the last one is older than 60 s.
- **Diagnostics:** `diagnostics()` returns events newest first. `recordDiagnostic` rejects types that do not
  start with `js.` or are longer than 40 characters.

### Freeze, unfreeze and closed
- The watch remembers released freeze ids (the last 8). A delayed `freeze`, or a snapshot `freeze`, carrying a
  released id is ignored: the ack is `stale`, or the snapshot's freeze is dropped.
- Please still send `controlRevision + 1` with `unfreeze` and `closed`. A freeze older than the highest control
  revision is refused with `stale`.

### Control ACKs
- Every v2 control ACK carries `freezeId`, which is null for `closed`.
- A received `freeze` ACK also carries `deviceId` and `sequence` (the checkpoint).
- The bridge exposes the ACK as `inspectWorkout().controlConfirmation.body`.

### Snapshot ACK codes on the watch
| Code | Meaning |
| --- | --- |
| `closed` | The session is in the watch's closed list. |
| `stale` | Older revision or control revision, or legacy control. |
| `pending` | A switch while the watch has unimported actions. This is `inspectWorkout().confirmation.body.code`. |

### RestCoordinator
- `start` trims `next.title` to 120 characters and `next.text` to 200.
- `restChanged` is emitted, retained, from every effects apply. That covers each commit, `claimBackup`,
  `configure` and app start.
- A running timer whose time is up reads as `state: "ended"` with `remainingMs: 0`.
- **Adding time at zero restarts the rest.** A positive `adjust` on the current timer after it ran out (state
  running with 0 left, or ended) restarts it with exactly that many seconds, as a new revision with the backup
  scheduled. The same rule applies to a watch `editRest(+15)`. A negative adjust at zero, or any adjust on a
  skipped, cancelled or replaced rest, is `stale`.
- **Natural expiry is not a revision.** No `restState` is sent at the deadline, so the wrist alert is never
  cancelled by the phone's own expiry.
- Errors reject with the `SyncError` code as the Capacitor error code. For example, `stale` means the timer
  already ended, and `closed` means a start for a closed session.
- `restAlertTapped` is retained, so it also reaches JS after a cold start from the alert.

### Notification ids
- The backup alert is posted natively with id 71001 on channel `ironpath-rest`.
- `cancelNativeRestAlert()` (LocalNotifications) also removes it if it has been delivered. That is fine for the
  one-time migration.

## Review fix round
- **Review fields** (snapshot `reviews[].fields` and result v2 `fields`) are strict
  `{field, phone, requested, conflict: boolean}`.
  - They list EVERY field of the op's changes, and `conflict` marks the ones that actually conflicted.
  - A watch resolve with `keep:'watch'` re-sends all fields, so a conflicting complete keeps `completed:true`.
  - `inspect().conflicts[].fields[]` now also carries `conflict`.
- **`closeSession`.** `RestCoordinator.closeSession(ctx, id, finished)`; the plugin takes
  `closeSession({sessionId, finished?})`, default true.
  - `reason: 'switch'` (alias `finished:false`) only cancels the running rest; reasons finish | removed | restored, or no reason, also block the session.
  - Publishing a snapshot for a session lifts its block.
- **`RestCoordinator.applyEffects(ctx)`** applies effects under the coordinator lock, from the state as stored at
  that moment. All entry points use it.
- **Watch reboot recovery** keeps a shared rest's authoritative `revision`.
- **Watch closed sessions** are keyed by `epoch|sessionId`, so a restored session (new epoch) can be sent again.

## Storage and compat
- **One shared database.** `WorkStore` is now an `AutoCloseable` facade over one process-wide database per
  file.
  - `close()` releases only the handle; the database stays open.
  - The listener, the plugins and the watch UI share a single connection, so transactions are serialized.
  - `WorkStore(ctx).use { }` is unchanged.
- **Cached compat.** `inspectWorkout().compat` reads a cache and never touches the network.
  - The cache is refreshed in the background when it is older than 60 s.
  - It is refreshed immediately on a hello or a capability change (listener), and by explicit `compat()`.
- **`perm.snapshot`** is recorded at app start, on resume and on `configure()`, but only when the snapshot
  changed (`Diagnostics.recordIfChanged`).

## Wire details beyond the design (native only, invisible to TS)
- **Rest ACKs.** `restOp`, `restState` and `restArmed` are acknowledged on `/ironpath/rest/v2` with
  `ack{type, state, code, reason}`.
  - A watch `restOp` is marked `received` on its ACK and deleted only when a `restState` watermark covers it.
- **`restArmed` never bumps the coordinator revision.** If it did, the backup would be re-armed in a loop.
  - The watch applies `restState` watermarks on every packet.
  - It applies the timer only when the revision is newer.
- **Fresh-measurement anchors** live in `packets.meta`:
  - `restOp`: `{createdElapsed, createdWall, boot}` on the watch outbox; `{recvElapsed, recvBoot, ageMs, uncertain}`
    on the phone inbox;
  - `restState`: `{startElapsed, endsElapsed, boot, running}`.

- **Outbox resend backoff.** `WorkClient.flush` sends only rows that are due (`WorkStore.dueOutgoing`): a new row
  at once, an unacknowledged one again after 2 s, 4 s … capped at 60 s. A capability change, a peer hello or a
  freeze (`retryReceivedCommands`) makes every row due 1 s after its last send. Calling `flush` often is cheap.
- **Re-deliveries are ACK-only.** An identical snapshot (same id), restState (no newer revision, nothing
  consumed), restArmed (same body) or restOp (same id) is acknowledged again without re-applying it, without a
  new status packet, and without a WORK_CHANGED broadcast. Repeats are logged as `sync.duplicate` on the 1st,
  10th, 100th … copy only.
- **Unknown peers.** `status`, `restOp` and `restArmed` from a watch that is not `phonePeer`, and `restState` from
  a phone that is not `watchPeer`, get `ack{state:'rejected', code:'stale'}` (`sync.stalePeer`). A v2 `mutation`
  from an unknown watch is still left unacknowledged so the logged set is retried, never dropped.
- **Rest high-water marks.** The watch scopes `restLastRevision`/`restWatermark` to the restState `epoch`
  (`restRevisionEpoch`); a new epoch restarts them from the phone's values and drops rest ops of other epochs.
  The phone takes a watch it has no watermark for at its lowest held sequence after a 2 s grace (held ops stay
  unacknowledged until then). Both are recorded as `rest.watermark`.
- **Diagnostics chain.** One `diagRequest` is in flight at a time (10 s expiry); a chunk that does not advance
  `diagWatchCursor` is ignored and not logged.

## Debug logging (phone 1.0.8 / watch 0.6.0)
- **Flag.** `Diagnostics.setDebug(ctx, enabled[, source])` / `isDebug(ctx)`, stored in the diagnostics
  database's `meta` table (key `debug`, default on). A change records `diag.config {debug, source}`.
  `summary()` also returns `debug`.
- **Retention.** Debug on: 5000 events per device and 30 days; off: 500 and 14 days. Pruning runs on
  each insert, so switching off trims on the next event. `recent()` returns up to 10 000 (both devices).
- **Verbose events.** `Diagnostics.debug(ctx, type, data)` records only while the flag is on:
  `debug.packet` (every packet sent with `WorkClient.send` or received, except diagRequest/diagChunk:
  `{dir, type, v, id, bytes, peer}` with 8-character ids, `of`/`state` for ACKs), `debug.flush`
  (outbox rows sent), `debug.alarm` (set / cancel / fire), `debug.service` (listener and rest service
  create / destroy), `debug.ambient`, `debug.app` (resume / pause / process start / Ongoing changes),
  `debug.walk` (follow / stop / serviceRefused).
- **`diagConfig {debug: boolean}`** (v2, work path). Phone → watch only, sent with `WorkClient.send`
  (never stored, never acknowledged) by the plugin's `setDebugLogging({enabled})` and on every watch
  hello. The watch applies it with source `phone`. Watch 0.5.x rejects it as an unknown type in
  `decode`; the listener logs and drops undecodable packets (`LinkListenerService.decodeOrNull`) without
  an ACK or a store write, so nothing else changes. Phones before 1.0.8 never send it, and a watch with
  no config keeps the default (on). No hello feature is added: phone 1.0.7 rejects unknown features.

## Additional public API
| Class | Additions |
| --- | --- |
| `Clock` | `boot(Context)` |
| `RestCoordinator` | `recover(Context)` (boot / process start) |
| `WorkClient` | `isWatch`, `send(ctx, peer, packet)`, `helloIfStale`, `requestDiagnostics`, `compat`, `sendDiagConfig` |
| `WorkStore` | `hello(...)`, `peerHello`, `watchStatus`, `phoneShared`, `state` / `putState`, `outgoing(Clock)` |
| `Diagnostics` | `TYPES`, `device`, `lastSeq`, `chunk`, `importEvents`, a `record` overload, `setDebug`, `isDebug`, `debug`, `shortId` |
| `NextUp` | `label(step)` |
| `RestRules` | `Result` |
| `RestEffects` | `NONE` |

## Protocol 3 (Phase 4, watch 0.7.0 / phone 1.2.0)

Additive on top of v2: same envelope (`version: 2`) and paths. Old peers keep working.

- **Negotiation.** `hello.protocols` is `[1,2,3]`. The feature list is unchanged, because v2 peers reject
  unknown feature names but accept any protocol number 1..99. `WorkStore.extHello(hello)` = shared v2
  hello that also lists 3. The watch view shows it as `peer.ext`.
- **Snapshot steps** may carry `ramp`, `drop`, `timed` and `intervals` (see `watchStepExtShape` in
  `src/watch/protocol.ts`). A step's `actual` may add the extension fields that step needs
  (`MutationRules.EXT_FIELDS`: `durationSeconds`, `durationLeft/Right`, `drop*`, `avg/maxHeartRate`).
  - Phone JS always builds them. `WorkStore.publish` strips them (`downgradeSnapshot`) when the selected
    watch's hello lacks 3. It also marks `timePerSide`/`intervals` steps unsupported and drops
    extension fields from reviews, so a 0.5/0.6 watch never sees an unknown key.
  - Ramp sets: `restAfter` on the LAST ramp step is `rampRestSeconds` (no rest between ramp sets). This
    holds for v2 watches too.
- **Mutations** may name extension fields. On the watch, `sparse()` accepts one only when the projected
  step's `actual` has it. Otherwise it throws `SyncError("legacy")`, so an older phone never gets one.
  `drop*` map to `SetResult.drops[0]` on the phone (`applySetFields`). An undone single drop removes
  `drops`.
- **Drop sets.** `logSet` on a step with an unlogged drop starts no rest. A running rest is skipped,
  as with zero rest. `logDrop(setId, expected, changes, …)` sends an `edit` with
  `dropCompleted:true` and starts the set's `restAfter`. Undo cancels that rest. `inspect().pendingDrop`
  is the set id of the completed working set whose drop comes next, or null.
- **Heart rate.** New packet `heartRate` (watch→phone, `/work/v2`). It is not durable and gets no ACK.
  `WorkClient.sendHeartRate` sends it only to a phone whose hello lists 3. The phone keeps the latest
  as `inspect().heartRate = {sample, receivedAtWall, peer}`. JS reads it with
  `watchHeartRate(sessionId?, setId?)` in `src/watch/transport.ts`. The walk's final avg/max travel in
  the completing mutation (`avgHeartRate`/`maxHeartRate`).

## Protocol 4 (shared walk clock, watch 0.7.1 / phone 1.2.1)

The interval walk runs on one clock, the phone's `intervalLog`. A start, pause or resume on either device
moves both.

```mermaid
graph LR
  W[Watch tap] -->|mutation op 'walk'| P[Phone decideMutation]
  T[Phone tap] --> L[intervalLog]
  P -->|applyIntervalTap| L
  L -->|snapshot intervals.clock| S[WalkSync.reconcile on the watch]
```

- **Negotiation.** `hello.protocols` is `[1,2,3,4]`. `WorkStore.walkHello(hello)` = a shared hello that
  lists 4. `WorkStore.publish` removes `intervals.clock` (`stripWalkClock`) for a watch that lists 3 but
  not 4.
- **Snapshot.** `intervals.clock = {activeMs, runningSinceWall|null} | null`:
  - `activeMs` is the active time of the closed spans.
  - `runningSinceWall` is the start of the open span.
  - The value is null before the walk starts.
- **Walk op.** A mutation with `op: 'walk'` and `walk: {action: start|pause|resume, atWall}`.
  - `expected` and `changes` are empty, and `undoOf`, `resolves` and `keep` are null.
  - The watch sends it with `WorkStore.logWalk(setId, action, atWall)`. If the phone doesn't list 4, nothing
    is sent and the return value is null.
  - The phone applies it with `applyIntervalTap`, which never creates a review:
    - a start when the walk is already started does nothing (the phone's clock wins);
    - a pause or resume that doesn't fit the current state does nothing;
    - the time is clamped between the log's last edge and now.
- **Watch follows.** `WalkSync.reconcile` runs on every `WORK_CHANGED` broadcast and on every poll. It
  skips the clock while the step is marked `walkPending`: `WatchProjection` sets that from the moment a walk
  op is queued until a base snapshot covers its sequence (an answered op alone is not enough, because the
  stored clock still predates it). Taps go through `WalkSync.tap`, which queues the op before it changes the
  local walk, under the same lock. Otherwise reconcile does the following:
  - Starts, pauses or resumes the local walk to match.
  - Re-anchors it with `WalkSession.alignTo` when the two clocks differ by more than 1.5 s.
  - Stops it, without logging, when the phone has completed the set.
  - If the phone's clock is absent, it never stops a watch walk.
  - Stops it, without logging, when the phone has closed the workout.
  - Starts `IntervalWalkService` again when the walk is in step but the service is not running.
- **Starting with the app closed.** Android refuses a foreground service started from the background. The
  service is then started by an exact alarm, which is exempt. Without the exact-alarm permission the watch
  posts a notification, and opening the app starts the service. The health type may be refused in the
  background; the service runs as special use and regains heart rate when the app is opened.

## Protocol 5 (hints, holds, slow-first walks, watch 0.8.0 / phone 1.3.0)

Listed in `hello.protocols` as `5` (`WorkStore.PROTOCOL_PLAN`). The envelope is unchanged.

- Step `hint` (optional): `{weight, reps, repsLeft, repsRight, durationSeconds, durationLeft,
  durationRight, effort}`. The same set last time, as the phone's `setHint()` returns it; every
  value may be null. `effort` is `rir` or `rpe`; the watch offers its RIR tile only for `rir`.
- `time` steps are supported: they carry `timed {low, high}` and `actual.durationSeconds`.
- `intervals.slowFirst: true`: each cycle runs `recover` before `work`. Absent means fast first.

`WorkStore.stripPlan` rewrites a snapshot for a peer on protocol 3 or 4: no `hint`, no
`slowFirst`, and `time` steps and slow-first walks become `supported: false` (log on phone).

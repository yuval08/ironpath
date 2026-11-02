# Send workouts to the watch automatically

Date: 2026-11-01
Status: Implemented (phases A–C) — 2026-11-01. Phase D (release build, device smoke test) pending.
Targets: phone **1.0.8**, watch **0.6.0**. Auto-send adds no packet types, so mixed versions keep
working: an older watch simply behaves as today. (The separate debug logging switch adds one
non-durable phone → watch packet, `diagConfig`, which older watches reject and ignore.)

## Summary

Today the workout only reaches the watch after tapping **Send workout to watch** on the phone, and the
watch shows nothing until its app is opened. The goal is Hevy-style behaviour:

- Start or resume a workout on the phone → it appears on the watch with no tap.
- The watch face shows a workout icon (Wear OS *Ongoing Activity*); tapping it opens the current set.
- Finishing on the phone clears it from the watch.

The **Send workout to watch** button stays as a fallback and for the cases auto-send deliberately skips.

Why it was manual: the v1 watch link was a one-way handoff where the watch took control, so an explicit
tap protected against handing off the wrong workout. Since v2 (phone 1.0.6 / watch 0.5.0) both screens
edit the same workout, so the handoff risk no longer applies to the common case.

## Behaviour

```mermaid
graph TD
    A[Workout screen open, session in progress] --> B{Auto-send on, Android app, one shared v2 watch reachable?}
    B -->|no| M[Show Send workout to watch button as today]
    B -->|yes| C{What does the watch hold?}
    C -->|this workout already| Z[Nothing to do]
    C -->|nothing, or a completed / closed workout| S[Send this workout in the background]
    C -->|a different unfinished workout| M
    S --> W[Watch stores snapshot]
    W --> O[Watch posts Ongoing Activity: icon on watch face + notification]
    O --> T[Tap opens current set]
    F[Finish on phone] --> X[closed control] --> Y[Watch clears Ongoing Activity]
    R[Watch reconnects later during the workout] --> B
```

Rules:

- **Never switch away from another unfinished workout automatically.** If the watch holds a different
  in-progress workout (the Saturday duplicate case), show the button and let the user decide; a switch
  freezes and drains the old workout and can take up to ~8 s.
- **Never block or prompt.** Auto-send runs in the background, shows no confirm dialogs and no error
  toasts; failures only update the Galaxy Watch card status line and retry on the next trigger.
- **Idempotent.** Re-opening the screen, app resume and the reconnect poll may all trigger it; it is a
  no-op when the watch already shows this workout.
- **Setting:** *Settings → Watch → Send workouts to my watch automatically*, default **on**, saved in
  JSON backups like the other preferences.

## Implementation phases

### A. Phone: auto-send logic (src/watch, TypeScript)

- Add `autoSendToWatch(sessionId)` in `src/watch/transport.ts`, built on the existing
  `sendWorkoutToWatch` / `selectShared` (no new sync paths). It returns early unless
  `watchLinkSupported()`, the setting is on, `watchCompat()` reports `sharedMode` with a reachable peer,
  the session is `inProgress`, and the current selection is empty, closed, or a completed session.
- Guard against overlapping runs with a module-level in-flight promise (same pattern as `draining`).
- Record `js.autoSend` diagnostics (sent / skipped + reason) so failures can be traced like Finish.
- Unit tests: each skip reason, the send path, idempotency, and "different unfinished workout → skip".

**Exit:** vitest covers every branch; no change to manual send behaviour.

### B. Phone: triggers and UI

- Call it from `WorkoutScreen` once the session has loaded (covers new workouts from Dashboard and
  Plan, and resumed ones), and from the existing watch status poll when the link changes to `shared`
  (watch came back in range mid-workout).
- `WatchWorkoutHandoff`: when auto-send has delivered, show "On your watch" status instead of the send
  prompt; keep the button visible only when auto-send skipped (e.g. another workout on the watch) or
  failed.
- Settings toggle + backup/restore field + migration default `true`.

**Exit:** start a workout with the watch connected → card shows it on the watch without a tap.

### C. Watch: show the workout without opening the app (android/wear)

- Verify, then fix: today `Ongoing.update` runs from rest changes and the open app. When a snapshot
  arrives while the watch app is closed, post the Ongoing Activity anyway: register a receiver for the
  existing `com.ironpath.app.WORK_CHANGED` broadcast (sent by `LinkListenerService.changed()`) that
  reads the stored snapshot and calls `Ongoing.update`.
- Make sure the `closed` control (phone Finish) and a switch both clear or replace it.
- Optional, off by default: a single short haptic when a new workout arrives.
- Wear OS does not allow apps to open themselves from the background; the Ongoing Activity icon and
  notification are the supported equivalent (what Hevy and Samsung Health use).
- Unit tests for the receiver decision (post / replace / clear); bump watch to 0.6.0.

**Exit:** with the watch app closed, starting a workout on the phone shows the workout icon on the
watch face within a few seconds; finishing clears it.

### D. Release

- Build the APK pair, run vitest, wear-link JUnit, watch unit tests, lint.
- Physical smoke test on the Honor phone + Galaxy Watch7: start, resume, watch out of range then back,
  two unfinished workouts, finish on phone, phone app killed mid-workout.
- Update `docs/` (user guide + workout alerts) and the phase tracker.

## Implementation notes

- `autoSendToWatch(sessionId, trigger)` in `src/watch/transport.ts`; skip reasons: `disabled`,
  `notInProgress`, `noWatch`, `unreachable`, `notShared`, `alreadyOnWatch`, `otherWorkout`,
  `closedOnWatch` (the watch closed this session), `busy` (another session's auto-send in flight).
  Overlapping calls for the same session share one promise. Each run records `js.autoSend`
  `{trigger, result, reason|error, ms}`. Tests: `src/watch/autoSend.test.ts`.
- Triggers: `WorkoutScreen` once the session has loaded (`open`) and when the app becomes visible
  (`resume`); `WatchWorkoutHandoff` when the polled link becomes `shared` (`reconnect`).
- Card: "On your watch" once confirmed (button hidden); the button stays for skips, failures and
  auto-send off. Setting `autoSendToWatch` (default on, settings schema v7 migration, in backups),
  switch in **Settings → Galaxy Watch**.
- Watch: before this change the Ongoing Activity was only posted by `RestRuntime.arm` (rest effects,
  which run for a snapshot only when it changed the stored rest) and the rest service, so a new
  workout arriving with the app closed showed nothing. `WorkChangedReceiver` (manifest receiver for
  the package-scoped `WORK_CHANGED`) now re-reads stored state and calls `Ongoing.refresh` on every
  change; `OngoingPlan.decide` (post / replace / update / clear) is unit tested. The optional
  arrival haptic was not added.

## Out of scope

- Starting a workout from the watch.
- Automatically switching the watch between two unfinished workouts.
- iOS / browser PWA (no watch link).

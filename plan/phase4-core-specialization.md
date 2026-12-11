# Phase 4 — Core Specialization & Athletic Conditioning: implementation spec

Status: **implemented** in phone 1.2.0 / watch 0.7.0 (see [release notes](../docs/releases/1.2.0.md)). Deviations from this spec are listed in §8.

Source: the Phase 4 program brief (9 weeks, 14 Dec 2026 to 12 Feb 2027, 27 gym sessions + 18 interval walks).

## 1. Gap analysis: what the app can and can't do today

| Brief requirement | Today | Gap |
|---|---|---|
| Straight sets, rest after each set | ✅ block / exercise `restSeconds` | — |
| Supersets, no rest between members, group rest after round | ✅ `superset: true`, rest only on block | — |
| Unequal superset set counts (3 + 2: last round solo) | ✅ `nextUp` picks the member with the fewest completed sets | — |
| Warm-up sets shown apart from working sets | ✅ `rampSets` (count only) | **Ramp reps and % of working weight not prescribable** (12@40%, 6@65%, 3@80%) |
| Unilateral reps per side | ✅ `repsPerSide` → `repsLeft`/`repsRight` | — |
| Unilateral **timed** sides tracked independently | ⚠️ `timePerSide` stores one `durationSeconds` | **Need `durationLeft`/`durationRight`** |
| Drop sets (week-dependent, on a specific set) | ❌ | **New: schema, compiler, session data, engine, UI** |
| Tue/Thu Japanese interval walking with auto-transitions, alerts | ❌ (`treadmill` entry = one minutes/speed/incline row) | **New: interval entry style + interval timer screen** |
| Speed, incline, distance, HR per walk | ⚠️ speed/incline/minutes exist; no distance on treadmill rows, no HR | **Add distance + avg HR fields** |
| Five training days incl. 2 cardio days | ⚠️ `dayType` is `upperA/lowerA/mobility/upperB/lowerB` | **Add `fullA/fullB/fullC/cardioA/cardioB` slots** (additive enum) |
| Fixed start date 14 Dec 2026 | ✅ new plans start next Monday = 14 Dec | — (plus date picker on creation) |
| Body-composition baseline + weekly tracking, weekly averages | ❌ only `bodyweight` per session | **New: body-composition entries + Progress card** |
| Progression: double / band assist / reps / time +5 s | ✅ all exist | Verify core uses `reps`, timed uses `time` |
| Exercise library | ⚠️ most exist | **5 new exercises** (below) |

### Exercise mapping (reuse first, no substitution)

| Brief | Library ID | Action |
|---|---|---|
| Smith machine squat | `smith-machine-squat` | reuse |
| Assisted pull-up | `band-assisted-pull-up` (alias `assisted-pull-up`) | reuse — history carries over from Phase 3 |
| Machine chest press | `chest-press-machine` | reuse |
| Lying leg curl | `lying-leg-curl` | reuse |
| Standing calf raise | `standing-calf-raise` | reuse |
| Suitcase carry | `suitcase-carry` | reuse |
| Leg press | `leg-press` | reuse |
| Seated dumbbell shoulder press | `seated-dumbbell-shoulder-press` | reuse |
| Hip thrust | `hip-thrust` | reuse |
| Kneeling cable crunch | `cable-crunch` | reuse (already the kneeling variant) |
| Tibialis raise | `tibialis-raise` | reuse |
| Pallof press | `pallof-press` | reuse |
| Incline dumbbell bench press | `incline-dumbbell-press` | reuse, 30° in notes |
| Supported step-up | `step-up` | reuse, "hold a rail" in notes |
| Face pull | `cable-face-pull` | reuse |
| Backward treadmill walk (8 min post-workout) | `backward-treadmill-walk` | reuse, finisher — not counted in the 50 sets |
| **Seated cable row** | `seated-cable-row` | **new** (no chest-supported row, per §12) |
| **Decline lying knee raise** | `decline-knee-raise` | **new** |
| **Controlled back extension** | `back-extension` | **new** (neutral spine, hip hinge, 3 RIR) |
| **Side plank** | `side-plank` | **new**, `timePerSide` |
| **Japanese interval walking** | `japanese-interval-walk` | **new**, `intervals` entry style |

## 2. Data model changes

```mermaid
graph TD
  J[core-specialization-9wk.json] -->|programSchema| C[compile.ts]
  C -->|per week| P[ExercisePrescription]
  P --> R[rampPlan: reps + % per warm-up set]
  P --> D[dropSet: enabled for this week?]
  P --> I[intervals: segments + cycles]
  P --> S[WorkoutSession.results.sets]
  S --> DS[SetResult.drops: weight + reps per drop]
  S --> LR[durationLeft / durationRight]
  S --> TW[distance, avgHeartRate on interval rows]
  B[bodyComposition table] --> PR[Progress: weekly averages vs baseline]
```

### Program JSON (`programSchema.ts`), all new fields optional so existing plans still parse

- Exercise `ramp`: `[{ reps, percent }]`, replaces `rampSets` count when present (count = length).
- Exercise `dropSet`: `{ weeks: number[], setNumber, drops, reductionPercent, reps: [low, high], restBeforeDropSeconds: 0, rir: [1, 1] }`. Validated: `restBeforeDropSeconds` must be 0, `setNumber` ≤ `sets`, exercise must be loaded.
- Exercise `intervals`: `{ warmUpSeconds, cycles, work: { seconds, label, rpe }, recover: { seconds, label, rpe }, coolDownSeconds }`.
- Day `dayType` enum gains `fullA, fullB, fullC, cardioA, cardioB`.
- Root `startDate` (optional) — a program may pin its start date.

### Compiled prescription (`ExercisePrescription`)

- `rampPlan?: { reps, percent }[]`
- `dropSet?: { setNumber, drops, reductionPercent, repsLow, repsHigh, targetRir } | null`. Compiled **per week**: present in weeks 3–9 only, so a week's plan states exactly what to do.
- `intervals?` as above.

### Session data (`SetResult`), additive, SCHEMA_VERSION 7 → 8 with a no-op migration

- `drops?: { weight, reps, completed }[]`: original weight/reps stay on the set and the reduced segment is stored separately, as §3 requires.
- `durationLeft?`, `durationRight?` for `timePerSide`.
- `distanceMeters` (exists), `avgHeartRate?`, `intervalLog?: { segment, startedAt, endedAt }[]` for walks.

### Body composition: new Dexie table `bodyComposition`

`{ id, date, weight, bodyFatPercent, fatMass, fatFreeMass, muscleMass, skeletalMusclePercent, bmi, visceralFat, bmr, waistCm, waistToHeight, notes }`. Seeded with the 10 Dec 2026 baseline. Added to the JSON backup (backup schema stays backward-compatible: the field is optional on import).

## 3. Execution engine

```mermaid
stateDiagram-v2
  [*] --> Ramp: exercise has rampPlan
  Ramp --> Working: ramp sets logged (no rest timer)
  [*] --> Working
  Working --> NextMember: superset, not last member of round
  NextMember --> Working: no rest timer
  Working --> Drop: set == dropSet.setNumber and week enabled
  Drop --> Rest: drop segment completed
  Working --> Rest: last member / straight set
  Rest --> Working: next set or next block
```

- `nextUp` / SetRow: when a working set with a drop is completed, **no rest timer**; the drop row (prefilled at weight × 0.75, rounded to the load step) is presented immediately. Rest starts when the drop row is checked.
- Ramp rows show "12 reps @ 40% ≈ 54 lb", computed from the last session's working weight. Never counted, never start rest (as today).
- Volume, progression and PR code keep ignoring ramp sets, and now also drop segments. Double progression reads only the original working weight and reps.
- `timePerSide`: left and right durations are entered and stored separately. Rest starts after the right side.

### Rest and timing you actually take (owner feedback)

- **Between superset members: a 30 s transition, not a rest timer.** The brief forbids an automatic timer between A1 and A2, so the app moves straight to A2. The 30 s is counted in the session estimate (`timing.intraSupersetSeconds: 30`), so the displayed duration matches reality.
- **After the last warm-up set: a 60 s rest timer** before working set 1. There's still no timer between warm-up sets. New exercise field `rampRestSeconds: 60`, counted in the estimate. The same applies to the single "light preparation set" on Wednesday's row/press and on hip thrust.
- Estimates use 4 s/rep (loaded, controlled) and 30 s equipment transitions. The suite reports the computed resistance minutes per day against the 40–50 min target. If a day falls outside that range, the result goes to the owner. Rest is never shortened to fit the target (§10).

### Interval walking screen (Tue/Thu)

- Full-screen timer: current segment (Warm-up / Fast 1 of 5 / Recovery 1 of 5 / Cool-down), remaining time, total remaining, next segment.
- Auto-advances. Vibration + sound + native notification on every transition, reusing the existing rest-alert channels (`restNotifications` / `nativeRestNotifications`), so it works with the screen locked.
- Wall-clock based (like the rest timer) so it survives backgrounding. Pause/resume.
- At the end: log speed (fast and recovery), incline, distance and average HR (manual; no HR sensor is available to the PWA).

## 4. The program definition

`src/data/programs/definitions/core-specialization-9wk.json`, registered as built-in program `core-specialization-9wk`, plus a copy in `docs/` for the JSON import path. One schedule entry: `{ phase: "base", repeat: 9, title: "Week {n}" }`, with no deload or reload. Drop sets carry `weeks: [3..9]`.

- Days: Mon `fullA`, Tue `cardioA`, Wed `fullB`, Thu `cardioB`, Fri `fullC`.
- Warm-up checklist: "General warm-up & mobility — 10 min". Morning mobility and McGill Big 3 stay out of the app (as before).
- Each gym day ends with `backward-treadmill-walk` 8 min (finisher).
- RIR: compounds [1,2], isolation [1,2], core [2,3], back extension [3,3].
- Progression: compounds/isolation `double` with smallest load step. Pull-ups `bandAssist`. Knee raise, crunch, Pallof `reps`. Carry and side plank `time` (+5 s).

## 5. Validation (automated tests in `program.test.ts`)

All the checks from the brief, each as an assertion:

- 9 weeks; 27 gym days; 18 walk days; 6 superset groups/week; **50 working sets/week** (finishers and walks excluded); 14 drop segments (weeks 3–9 × 2); no `deload`/`reload` phase.
- Every non-final superset member has `restSeconds: 0`; every `dropSet.restBeforeDropSeconds === 0`.
- Drops only on `chest-press-machine` (Mon) and `lying-leg-curl` (Fri), set 3.
- No conventional deadlift, no `chest-supported-row`, no `seated-leg-curl`.
- No duplicate exercise IDs in the library.
- Exact exercise order per day matches the brief.
- Per-muscle weekly volume matches §11.
- Repository test: existing Phase 3 plan and its sessions are untouched after creating Phase 4.

## 6. Phases

| Phase | Scope | Ships as |
|---|---|---|
| **1. Library + schema** | 5 new exercises (+ videos), dayType enum, ramp %, drop-set and interval schema, compiler, schema v8 | tests only |
| **2. Program JSON + validation suite** | The full 9-week definition, registration, all §5 assertions | plan visible on Plan screen |
| **3. Gym engine + UI** | Ramp % rows, drop-set rows + rest gating, L/R timed entry, next-up text, Excel export columns | phone 1.1.0 |
| **4. Interval walking** | Interval screen, alerts, walk logging | phone 1.1.0 |
| **5. Body composition** | Table, baseline seed, entry form, Progress card with weekly averages | phone 1.1.0 |
| **6. Watch** | Drop-set step after its working set (rest gated on it); interval-walk screen with auto-transitions + haptics; **heart rate from the watch sensor** (Health Services exercise session) streamed to the phone, avg/max HR stored on the walk; protocol v2 additive step kinds `drop` and `interval` | watch 0.7.0 + phone 1.1.0 |
| **8. Health Connect** | Native Capacitor plugin (Android APK only, not the browser PWA). **Write:** each gym session and interval walk as `ExerciseSessionRecord` (walk segments as `ExerciseSegment`s), walk `DistanceRecord` + `HeartRateRecord` from the watch. Body-comp entries as `WeightRecord`, `BodyFatRecord`, `LeanBodyMassRecord`, `BasalMetabolicRateRecord`. **Read (optional):** weight/body fat from Samsung Health (e.g. a Galaxy Watch BIA reading) to prefill the body-comp form. Manifest permissions + required privacy-rationale activity; permissions screen in Settings; idempotent writes keyed by session id (`clientRecordId`) so a re-sync never duplicates | phone 1.2.0 |
| **7. E2E + docs** | Playwright: superset/drop flow, interval flow; update `plan-import.md`, `context.md` | — |

## 7. Decisions needing the owner

1. ~~Watch~~: **decided, included now** (phase 6).
2. ~~Heart rate~~: **decided, watch sensor** (phase 6); manual entry on the phone stays as the fallback when no watch is connected.
3. **Built-in vs import**: plan is to register it as a built-in program (start 14 Dec) **and** keep an importable JSON. OK?
4. **Seated cable row**, **decline knee raise**, **back extension**, **side plank** are new library entries rather than substitutes. Confirm, including the decline knee raise as a decline-bench lying raise (not the captain's chair).

## 8. Implementation status and deviations

All phases (1–8) are implemented. Owner decisions 3 and 4 in §7 were confirmed as
written: the program is built in **and** importable, and the four exercises are new
library entries (the knee raise is the decline-bench lying raise).

```mermaid
graph TD
  A[1. Library + schema v8] --> B[2. Program JSON + validation suite]
  B --> C[3. Gym engine + UI]
  B --> D[4. Interval walking]
  A --> E[5. Body composition]
  C --> F[6. Watch 0.7.0, protocol 3]
  D --> F
  C --> G[8. Health Connect]
  D --> G
  E --> G
  F --> H[7. Integration, E2E, docs]
  G --> H
```

Checks at the end of Phase 4:

- **Unit and type checks:** vitest 822 tests in 58 files; typecheck, ESLint and
  Prettier clean; `vite build` succeeds.
- **End-to-end:** Playwright passes 22 of 23 tests, including the 3 in
  `e2e/phase4.spec.ts`. The one failure is `workout-alerts.spec.ts`. It fails the same
  way on the pre-Phase-4 commit with the current headless Chromium, so Phase 4 did not
  cause it.
- **Android:** the Gradle wear and wear-link unit tests pass, and both debug APKs
  build (phone 10 / 1.2.0, watch 8 / 0.7.0).

Session-length estimate: resistance minutes, with the total including the 10 min
warm-up and the 8 min backward walk in brackets.

| Day | Weeks 1–2 | Weeks 3–9 |
| --- | --- | --- |
| Mon | 46 (65) | 47 (66) |
| Wed | 47 (66) | 47 (66) |
| Fri | 45 (64) | 46 (65) |

Every day is within the 40–50 / 58–68 targets, and no rest was shortened to get
there. The third round of each 3+2 superset A is unpaired, so it is charged
no transition and only the remaining member's work.

### Deviations

- **Versions:** phases 3–5 shipped together with phases 6 and 8 as phone **1.2.0**
  (no separate 1.1.0 build).
- **Session data:** it is richer than §2 describes.
  - Each `drops[]` entry also stores `rir`.
  - `intervalLog` entries carry an `index` (the cycle number).
  - Walks also store `maxHeartRate`, `workSpeed` and `recoverSpeed`.
- **Body-composition rows** also store `unit`, `heightCm`, `source` (`manual`,
  `healthConnect` or `baseline`) and `healthConnectId`.
- **Watch protocol:** the step kinds are sent as an additive **protocol 3** (`hello.protocols`
  `[1,2,3]`) rather than new v2 step kinds.
  - The native layer strips the extensions for watches older than 0.7.0.
  - The watch logs only the first drop (Phase 4 uses one).
  - Timed sides are entered with a seconds picker; there is no left/right countdown
    on the watch.
- **Drop owed after a watch-logged set:** when a working set that carries a drop is
  completed on the watch, the phone adds the owed drop row with a **blank weight**.
  A prefilled weight could clash with the watch's own drop edit. The phone shows the
  suggested weight and fills it in when the drop is ticked.
- **Heart rate:**
  - The phone's native layer logs every streamed watch reading (one per ~5 s) for the
    session, so the log survives a sleeping WebView. On Finish they are stored on the
    walk set (`heartRateSamples`) and written to Health Connect as a `HeartRateRecord`.
    Average and maximum also go into the session notes.
  - A walk with only manual HR entry (no watch) has no samples, so it gets no
    `HeartRateRecord`; nothing is fabricated from the average.
  - Heart rate during gym sessions is not recorded.
- **Interval alerts:**
  - Native lock-screen alarms are scheduled whenever notification permission is
    granted, even when "notify when rest ends" is off.
  - In the browser, the in-page timer runs only while the Workout screen is open.
    Collapsing the card no longer stops it.
- **Health Connect:**
  - Deleting a session or measurement in the app does not delete the Health Connect
    record.
  - The app's minSdk stays at 24 (`tools:overrideLibrary`); Health Connect is used on
    API 28+ only.
  - Editing an imported Health Connect row by hand keeps the source
    `healthConnect`, so the next import of the same day overwrites the edit.
- **Body composition** lives in a Progress card; there is no separate screen or
  More-menu entry.
- **Not verified on hardware:** the Health Services heart-rate sensor,
  foreground-service types, haptics with the screen off, Health Connect permission
  screens and writes, and lock-screen delivery of the interval alarms.

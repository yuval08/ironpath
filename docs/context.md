# Context

## What this is

A four-week "Movement & Joint Resilience" training block, tracked in a local-first PWA.
It is a **bridge phase** before a four-day hypertrophy routine — not a strength program
in its own right. Everything about the design follows from that.

## The person using it

Non-obvious facts that constrain the program. These came from the owner directly and are
not derivable from the code:

- **Knee sensitivity.** Could not tolerate reverse lunges. Depth on any squat pattern is
  dictated by comfort, never by a standard.
- **History of lower-back flare-ups.** Hence no conventional deadlifts and no heavy
  spinal loading anywhere in the block.
- **Recently completed the first strict pull-up of their life.** Pull-up progress is a
  headline goal, and the four-week target of 3–5 clean reps is displayed as a _target,
  not a promise_.
- Already does ~15 min of stretching plus the McGill Big Three most mornings.
  **That is deliberately not in the app** — it would double-count and inflate session time.
- Works at a farm on weekends. **Not tracked as a workout**; Sat/Sun are rest days.
- Trains Monday–Friday, ~60 minutes per gym session.
- Previous training logged in `../workout_tracker_12wk.xlsx` (12-week upper/lower/full
  split). Its `Bodyweight (kg)` header is the only reliable statement of units — **the
  loads are kg**.

## Device and units

- **Samsung Galaxy S22, Android Chrome.** This matters: `navigator.vibrate` works, so the
  rest timer buzzes; `navigator.storage.persist()` is auto-granted once installed. The iOS
  caveats scattered through the code comments do not apply to this user.
- **Units are kg** throughout.

## Programming constraints (hard requirements)

These are encoded in `src/data/program.ts` and asserted by tests in `program.test.ts`:

| Constraint                            | Where enforced                                                    |
| ------------------------------------- | ----------------------------------------------------------------- |
| No conventional deadlifts             | Test: "never programs a conventional deadlift or a reverse lunge" |
| No reverse lunges                     | Same test                                                         |
| No heavy spinal loading               | Goblet squat only; hip thrust instead of loaded squats            |
| ~60 min per session                   | `estimatedMinutes` ≤ 60, asserted per day                         |
| Supersets throughout                  | Encoded as `restSeconds: 0` on the first item of each pair        |
| Low-moderate load, higher reps        | 8–25 rep ranges, 2–3 reps in reserve                              |
| Substitution for every risky movement | `src/data/substitutions.ts`                                       |

## Why the Excel import exists but is no longer used

The original spec asked for an importer that reads a previous tracker and suggests
40–60% starting loads. It was built (`src/utils/excelImport.ts`, `ImportScreen.tsx`) and
works, but the owner correctly rejected it in practice: a fuzzy name matcher translating
across movement patterns produced nonsense — a 145 kg box squat became a _72.5 kg goblet
squat_, a barbell deadlift became a load for a bodyweight single-leg RDL.

**Starting weights are now seeded directly in `program.ts`** with judgement applied.
See [decisions.md](decisions.md#starting-weights-are-seeded-not-derived).

The import code is still present and tested, and is reachable from More → Import. It is
optional. If it is ever removed, note that the `importedWeights` Dexie table and its zod
schema are referenced by the backup format — leave those in place or bump the schema
version.

## Phase 4 — Core Specialization & Athletic Conditioning (Dec 2026 – Feb 2027)

The current block, and the context the older sections above do not cover. The owner's
brief is in [`../plan/phase4-brief.md`](../plan/phase4-brief.md) (verbatim). The approved
implementation spec is in
[`../plan/phase4-core-specialization.md`](../plan/phase4-core-specialization.md); where
the two differ, the spec wins.

- **What it is.** Nine weeks, Mon 14 Dec 2026 to Fri 12 Feb 2027. It is a core
  specialization and muscle-maintenance block, not a maximum-hypertrophy block. There
  are no deload, reload or intro weeks, because the vacation afterwards serves as the
  deload. Built-in program id `core-specialization-9wk`; the same definition is in
  [phase4-core-specialization.json](phase4-core-specialization.json) for import.
- **Week.** Mon Full Body A (anterior core), Tue Japanese interval walk, Wed Full
  Body B (anti-rotation), Thu interval walk, Fri Full Body C (posterior core). Sat/Sun
  are recovery. Morning mobility and the McGill Big 3 stay out of the app, as before.
- **Gym day.** Each one is:
  - a 10 min general warm-up checklist item;
  - ramp sets given as reps at a percentage of the working weight, with no timer
    between them and 60 s after the last;
  - working sets, straight sets and two supersets;
  - an 8 min backward treadmill walk as the finisher.
  There are exactly 50 working sets a week. Drops and ramps are not counted.
- **Supersets.** No rest timer between members. The 30 s it takes to change station
  is counted only in the time estimate. The group rest runs after the last member of
  each round. With unequal set counts (3 + 2), the extra round is done alone.
- **Drop sets** happen in weeks 3–9 only, on set 3 of the Monday chest press and of the
  Friday lying leg curl: 25% lighter, 8–12 reps, about 1 RIR. There is no rest before
  the drop; the rest starts after it. The drop is stored separately (`SetResult.drops`),
  and volume, progression and PRs ignore it.
- **Interval walks (Tue/Thu).**
  - Plan: 5 min warm-up, 5 × (3 min fast at RPE 6–7 / 3 min recovery at RPE 3–4),
    5 min cool-down, 40 min in total.
  - Walking only, never running: fast segments mean more speed or incline.
  - The phone runs a wall-clock segment timer with alerts. On Android, the
    transitions are scheduled as lock-screen notifications.
  - The watch can run the walk on its own and streams heart rate to the phone.
- **Body composition.** The baseline was taken on 10 Dec 2026: 200 cm, 200.4 lb,
  16.1% body fat, 93 cm abdominal circumference measured at the belly button. It is
  tracked weekly, and the Progress screen compares weekly (Mon–Sun) averages with
  the baseline and with the previous week. Readings can come from manual entry or
  from Health Connect (e.g. a Galaxy Watch BIA reading).
- **Session length.** The target is 40–50 min of resistance work, or 58–68 min
  including the warm-up and the backward walk. It is an estimate, and **rest is
  never shortened to fit it**. The estimate counts 4 s per rep, 30 s per station
  change and 30 s per superset transition. Computed resistance minutes (total
  including the 10 min warm-up and the 8 min walk in brackets):

  | Day | Weeks 1–2 | Weeks 3–9 (with drop) |
  | --- | --- | --- |
  | Mon Full Body A | 46 (65) | 47 (66) |
  | Wed Full Body B | 47 (66) | 47 (66) |
  | Fri Full Body C | 45 (64) | 46 (65) |

- **Restrictions carried forward.** No conventional deadlifts, no chest-supported
  rows, lying (not seated) leg curls, no lumbar hyperextension, and no forced reps or
  training to failure.

```mermaid
graph LR
  P[Phone 1.2.0<br/>Dexie: sessions + bodyComposition] -->|protocol 3 snapshot| W[Watch 0.7.0]
  W -->|set / drop / walk mutations<br/>avg + max HR| P
  W -->|heartRate packet every 5 s| P
  P -->|sessions, walks, body comp<br/>clientRecordId| HC[Health Connect]
  HC -->|weight + body fat, optional| P
```

# Docs

Context a future session (human or agent) needs to pick this project up without
re-deriving it. The root [`../README.md`](../README.md) covers setup, features and
the YouTube-link policy — these files cover the _why_, the _state_, and the _decisions_.

| File                                     | What's in it                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| [plan-import.md](plan-import.md) | JSON plan generation standard: fields, rest, supersets, progression, phases, and an importable example |
| [context.md](context.md)                 | Who this is for, the training constraints, and the non-obvious facts that shaped the build |
| [decisions.md](decisions.md)             | Design decisions and the reasoning behind them — read before changing any of them          |
| [operations.md](operations.md)           | How it's hosted, installed, updated and reset. Includes the origin/data-loss trap          |
| [review-findings.md](review-findings.md) | The multi-agent audit: every defect found, its fix, and what was checked and found clean   |
| [open-questions.md](open-questions.md)   | Decisions still owned by the user — nothing here is a bug                                  |

## Status at last update

- **Phone 1.2.0 / watch 0.7.0 — Phase 4 (Core Specialization & Athletic Conditioning)
  implemented.** The built-in `core-specialization-9wk` program starts Mon 14 Dec 2026.
  See [release 1.2.0](releases/1.2.0.md) and the spec in
  [`../plan/phase4-core-specialization.md`](../plan/phase4-core-specialization.md).
- Status at the end of Phase 4: all 814 unit tests in 58 files pass, and 22 of the 23
  end-to-end tests pass, including the new [`e2e/phase4.spec.ts`](../e2e/phase4.spec.ts).
  ESLint, Prettier, `tsc` and `vite build` are clean.
- The one end-to-end failure is `workout-alerts.spec.ts`, which checks the
  service-worker rest notification. It also fails on the commit before Phase 4 with
  the current headless Chromium, so it predates this work.
- Wear OS and wear-link unit tests pass, and both the phone and watch debug APKs build.
- Health Connect, the watch heart-rate sensor and interval lock-screen alerts are built
  and tested only in automated tests; none of them has been checked on a device.
- Installed as the Capacitor Android app plus the Galaxy Watch companion, and the PWA
  is still served on the tailnet.

```mermaid
graph LR
  A[Excel tracker<br/>workout_tracker_12wk.xlsx] -.superseded.-> B
  B[program.ts<br/>seeded weights] --> C[IndexedDB via Dexie]
  C --> D[Workout logging]
  D --> C
  C --> E[Excel export]
  C --> F[JSON backup]
  F --> C
  style A stroke-dasharray: 4 4
```

- [Supported exercise IDs](exercise-ids.md) — canonical IDs and import aliases.
- [Release 1.0.1](releases/1.0.1.md) — strength-plan import compatibility.
- [Release 1.2.0](releases/1.2.0.md) — Phase 4: core specialization, interval walks, body composition, watch HR, Health Connect.

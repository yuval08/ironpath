# Supported exercise IDs — 1.2.0

Use these exact IDs in plan JSON `exercise`, `alternatives`, `warmUp.exerciseId`,
and `keyLifts` references. Display names are not identifiers.

## Accepted import aliases

| Input                       | Stored canonical ID     |
| --------------------------- | ----------------------- |
| `assisted-pull-up`          | `band-assisted-pull-up` |
| `flat-dumbbell-bench-press` | `flat-dumbbell-press`   |

These aliases normalize during import so progression, videos, and history use the
same movement as existing plans. `assisted-pull-up` means **band assistance** here;
assistance-machine counterweights are a different input model.

## Canonical library

New in 1.2.0 (Phase 4): seated cable row, decline bench lying knee raise, controlled
back extension, side plank (`timePerSide`), and Japanese interval walking (`intervals`
entry style).

New in 1.0.1: incline barbell bench press, underhand lat pulldown, bent-over barbell
row, dumbbell biceps curl, triceps pushdown (bar/handle), cable chest fly, shoulder
six-ways, dumbbell hammer curl, and overhead cable triceps extension.

| ID                                 | Exercise                                     |
| ---------------------------------- | -------------------------------------------- |
| `ankle-rock`                       | Knee-Over-Toe Ankle Rock                     |
| `arm-circles`                      | Arm Circles                                  |
| `back-extension`                   | Controlled Back Extension                    |
| `backward-floor-walk`              | Backward Floor Walk (Supported)              |
| `backward-treadmill-walk`          | Backward Treadmill Walk                      |
| `band-assisted-pull-up`            | Band-Assisted Pull-Up                        |
| `band-external-rotation`           | Band External Rotation                       |
| `band-face-pull`                   | Band Face Pull                               |
| `band-lateral-walk`                | Band Lateral Walk                            |
| `band-pull-apart`                  | Band Pull-Apart                              |
| `band-row`                         | Band Row                                     |
| `band-straight-arm-pulldown`       | Band Straight-Arm Pulldown                   |
| `barbell-bent-over-row`            | Bent-Over Barbell Row                        |
| `bear-crawl`                       | Bear Crawl                                   |
| `bodyweight-squat`                 | Bodyweight Squat                             |
| `bodyweight-squat-supported`       | Supported Bodyweight Squat                   |
| `cable-chest-fly`                  | Cable Chest Fly                              |
| `cable-crunch`                     | Cable Crunch                                 |
| `cable-curl`                       | Cable Curl                                   |
| `cable-face-pull`                  | Cable Face Pull                              |
| `cable-lateral-raise`              | Cable Lateral Raise                          |
| `chest-press-machine`              | Chest Press Machine                          |
| `chest-supported-row`              | Chest-Supported Row                          |
| `chin-up`                          | Chin-Up                                      |
| `couch-stretch`                    | Hip Flexor Couch Stretch                     |
| `dead-hang`                        | Dead Hang                                    |
| `decline-knee-raise`               | Decline Bench Lying Knee Raise               |
| `decline-push-up`                  | Decline Push-Up                              |
| `deep-squat-hold`                  | Supported Deep Squat Hold                    |
| `dumbbell-biceps-curl`             | Dumbbell Biceps Curl                         |
| `dumbbell-hammer-curl`             | Dumbbell Hammer Curl                         |
| `dumbbell-lateral-raise`           | Dumbbell Lateral Raise                       |
| `farmer-carry`                     | Farmer Carry                                 |
| `flat-dumbbell-press`              | Flat Dumbbell Press                          |
| `forward-treadmill-walk`           | Forward Treadmill Walk                       |
| `glute-bridge`                     | Glute Bridge                                 |
| `goblet-squat`                     | Goblet Squat                                 |
| `hamstring-slider-curl`            | Hamstring Slider Curl                        |
| `hip-car`                          | Hip CAR (Controlled Articular Rotation)      |
| `hip-thrust`                       | Hip Thrust                                   |
| `incline-barbell-bench-press`      | Incline Barbell Bench Press                  |
| `incline-dumbbell-press`           | Incline Dumbbell Press                       |
| `incline-smith-press`              | Incline Smith Machine Press                  |
| `inverted-row`                     | Inverted Row                                 |
| `japanese-interval-walk`           | Japanese Interval Walking                    |
| `kickstand-rdl`                    | Kickstand Romanian Deadlift (Supported)      |
| `leg-extension`                    | Leg Extension                                |
| `leg-press`                        | Leg Press                                    |
| `lying-leg-curl`                   | Lying Leg Curl                               |
| `lying-leg-raise`                  | Lying Leg Raise                              |
| `monster-walk`                     | Monster Walk                                 |
| `negative-pull-up`                 | Negative Pull-Up                             |
| `neutral-grip-lat-pulldown`        | Neutral-Grip Lat Pulldown                    |
| `ninety-ninety`                    | 90/90 Hip Transition                         |
| `open-book`                        | Thoracic Open-Book Rotation                  |
| `overhead-cable-triceps-extension` | Overhead Cable Triceps Extension             |
| `pallof-press`                     | Standing Pallof Press                        |
| `pike-push-up`                     | Pike Push-Up                                 |
| `pike-push-up-elevated`            | Elevated-Hand Pike Push-Up                   |
| `quadruped-shoulder-tap`           | Quadruped Shoulder Tap                       |
| `rope-triceps-pressdown`           | Rope Triceps Pressdown                       |
| `scapular-pull-up`                 | Scapular Pull-Up                             |
| `scapular-push-up`                 | Scapular Push-Up                             |
| `seated-cable-row`                 | Seated Cable Row                             |
| `seated-dumbbell-shoulder-press`   | Seated Dumbbell Shoulder Press               |
| `seated-leg-curl`                  | Seated Leg Curl                              |
| `shoulder-car`                     | Shoulder CAR (Controlled Articular Rotation) |
| `shoulder-six-ways`                | Shoulder Six-Ways                            |
| `side-plank`                       | Side Plank                                   |
| `single-leg-balance`               | Single-Leg Balance                           |
| `single-leg-reach`                 | Single-Leg Reach                             |
| `sl-rdl-bodyweight`                | Bodyweight Single-Leg Romanian Deadlift      |
| `smith-machine-squat`              | Smith Machine Squat                          |
| `standard-push-up`                 | Standard Push-Up                             |
| `standing-calf-raise`              | Standing Calf Raise                          |
| `step-up`                          | Step-Up                                      |
| `strict-pull-up`                   | Strict Pull-Up                               |
| `suitcase-carry`                   | Suitcase Carry                               |
| `supported-split-squat`            | Supported Split Squat                        |
| `terminal-knee-extension`          | Band Terminal Knee Extension                 |
| `tibialis-raise`                   | Tibialis Raise                               |
| `triceps-pushdown`                 | Triceps Pushdown                             |
| `trx-row`                          | TRX / Ring Row                               |
| `underhand-lat-pulldown`           | Underhand Lat Pulldown                       |
| `wall-slide`                       | Wall Slide                                   |

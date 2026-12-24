import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Phase 4 — Core Specialization & Athletic Conditioning, end to end:
 * the Monday week-3 gym flow (ramp %, ramp rest, superset with no rest between
 * members, group rest, chest press set 3 -> drop -> rest), the Tuesday interval
 * walk on a fake clock, and a body-composition entry.
 */

const DB_NAME = 'movement-resilience';

async function freshApp(page: Page) {
  await page.goto('/');
  await page.evaluate(async (dbName) => {
    await new Promise<void>((done) => {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = () => done();
      req.onerror = () => done();
      req.onblocked = () => done();
    });
  }, DB_NAME);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  const gotIt = page.getByRole('button', { name: 'Got it' });
  if (await gotIt.isVisible()) await gotIt.click();
}

function readRows<T = Record<string, unknown>>(page: Page, store: string): Promise<T[]> {
  return page.evaluate(
    ([dbName, storeName]) =>
      new Promise<T[]>((done, fail) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = () => {
          const all = req.result.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          all.onsuccess = () => done(all.result as T[]);
          all.onerror = () => fail(all.error);
        };
        req.onerror = () => fail(req.error);
      }),
    [DB_NAME, store] as const,
  );
}

async function createCorePlan(page: Page) {
  await page.getByRole('link', { name: 'Plan', exact: true }).click();
  await page.getByRole('button', { name: /Start a new plan/i }).click();
  const sheet = page.getByRole('dialog', { name: 'Start a new plan' });
  await sheet.getByRole('combobox').first().selectOption('core-specialization-9wk');
  await sheet.getByRole('button', { name: /Create and make active/i }).click();
  await expect(sheet).toBeHidden();
}

/** Opens a day of the active plan from the Plan screen and clears the start gates. */
async function startDay(page: Page, week: number, day: RegExp) {
  await page.getByRole('link', { name: 'Plan', exact: true }).click();
  // The current week opens by itself; a click would fold it.
  const weekHead = page.getByRole('button', { name: new RegExp(`^Week ${week}\\b`) });
  if ((await weekHead.getAttribute('aria-expanded')) !== 'true') await weekHead.click();
  await page.getByRole('button', { name: day }).click();
  await page.getByRole('button', { name: /Start this workout/ }).click();
  const warmUpDone = page.getByRole('button', {
    name: /Warm-up done — start the workout|^Start workout$/,
  });
  await warmUpDone.first().click();
  const painSheet = page.getByRole('dialog', { name: 'Pain before training' });
  if (await painSheet.isVisible().catch(() => false))
    await painSheet.getByRole('button', { name: 'Save' }).click();
}

const card = (page: Page, name: string) =>
  page.locator('.exercise-card', { hasText: name }).first();

async function expand(cardLocator: Locator, name: RegExp) {
  const head = cardLocator.getByRole('button', { name }).first();
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'true');
}

/** Ticking a set opens the reps and RIR sheet above everything else. */
async function closeSetSheet(page: Page) {
  const sheet = page.locator('.set-logged');
  await sheet.getByRole('button', { name: 'Done' }).click();
  await expect(sheet).toBeHidden();
}

async function skipRest(page: Page) {
  await page.getByRole('button', { name: 'Skip rest' }).click();
  await expect(page.locator('.rest-overlay')).toBeHidden();
}

test.describe('Phase 4 — core specialization', () => {
  test('Monday week 3: ramp %, ramp rest, superset without rest, group rest, drop then rest', async ({
    page,
  }) => {
    await freshApp(page);
    await createCorePlan(page);
    await startDay(page, 3, /^Monday — Full Body A/);
    const overlay = page.locator('.rest-overlay');

    // --- Ramp rows: reps @ % of today's working weight, rounded to the 5 lb step.
    const squat = card(page, 'Smith Machine Squat');
    await expand(squat, /Smith Machine Squat/);
    await squat.getByLabel(/^Set 1 of 3 lb/).fill('135');
    await expect(squat.getByText('12 reps @ 40% ≈ 55 lb')).toBeVisible();
    await expect(squat.getByText('6 reps @ 65% ≈ 90 lb')).toBeVisible();
    await expect(squat.getByText('3 reps @ 80% ≈ 110 lb')).toBeVisible();

    // No timer between warm-up sets...
    await squat.getByRole('button', { name: 'Mark set Ramp 1 complete' }).click();
    await expect(overlay).toBeHidden();
    await squat.getByRole('button', { name: 'Mark set Ramp 2 complete' }).click();
    await expect(overlay).toBeHidden();
    // ...and 60 s after the last one.
    await squat.getByRole('button', { name: 'Mark set Ramp 3 complete' }).click();
    await expect(overlay).toBeVisible();
    await expect(overlay.locator('.count')).toHaveText(/^(1:00|0:5\d|60|5\d)$/);
    await skipRest(page);

    // --- Superset A: chest press (3 sets, drop on set 3) + lying leg curl (2 sets).
    const a1 = card(page, 'Chest Press Machine');
    const a2 = card(page, 'Lying Leg Curl');
    await a1.scrollIntoViewIfNeeded();
    await expand(a1, /Chest Press Machine/);
    for (const round of [1, 2]) {
      await a1.getByLabel(new RegExp(`^Set ${round} of 3 lb`)).fill('100');
      await a1.getByRole('button', { name: `Mark set ${round} of 3 complete` }).click();
      await closeSetSheet(page);
      // A1 -> A2 is a transition, never a rest timer.
      await expect(overlay).toBeHidden();
      await expect(a2.getByRole('button', { name: /Lying Leg Curl/ }).first()).toHaveAttribute(
        'aria-expanded',
        'true',
      );
      await a2.getByLabel(new RegExp(`^Set ${round} of 2 lb`)).fill('60');
      await a2.getByRole('button', { name: `Mark set ${round} of 2 complete` }).click();
      await closeSetSheet(page);
      // The group rest belongs to the end of the round.
      await expect(overlay).toBeVisible();
      await skipRest(page);
    }

    // Round 3 is chest press alone, and set 3 carries this week's drop.
    await expand(a1, /Chest Press Machine/);
    await expect(a1.getByText(/Then drop −25%/)).toBeVisible();
    await a1.getByLabel(/^Set 3 of 3 lb/).fill('100');
    await a1.getByRole('button', { name: 'Mark set 3 of 3 complete' }).click();
    // No rest before the drop: the drop row is presented at once, 25% lighter.
    await expect(overlay).toBeHidden();
    await expect(a1.getByText(/Drop now — no rest/)).toBeVisible();
    await expect(a1.getByText('Drop: 75 lb × 8-12')).toBeVisible();
    await expect(a1.getByLabel(/^Set 3 drop lb/)).toHaveValue('75');
    await a1.getByLabel(/^Set 3 drop Reps/).fill('10');
    await a1.getByRole('button', { name: 'Mark set 3 drop complete' }).click();
    // The set and its drop share one sheet, with the rest already counting down.
    const logged = page.locator('.set-logged');
    await expect(logged.getByRole('timer')).toHaveText(/Rest/);
    await logged.getByRole('button', { name: 'RIR 1', exact: true }).click();
    await logged.getByRole('button', { name: 'Drop RIR 0' }).click();
    await closeSetSheet(page);
    // Rest starts only once the drop is done.
    await expect(overlay).toBeVisible();
    await skipRest(page);

    // The drop is stored apart from the working set's own weight and reps.
    const sessions = await readRows<{
      results: {
        exerciseId: string;
        sets: {
          isWarmUp: boolean;
          weight: number | null;
          completed: boolean;
          drops?: { weight: number | null; reps: number | null; completed: boolean }[];
        }[];
      }[];
    }>(page, 'sessions');
    const press = sessions[0]!.results.find((r) => r.exerciseId === 'chest-press-machine')!;
    const working = press.sets.filter((s) => !s.isWarmUp);
    expect(working[2]).toMatchObject({ weight: 100, completed: true });
    expect(working[2]!.drops).toEqual([
      expect.objectContaining({ weight: 75, reps: 10, completed: true }),
    ]);
    expect(working[0]!.drops).toBeUndefined();
  });

  test('Friday side plank is timed per side, then asks for RIR', async ({ page }) => {
    await page.clock.install();
    await freshApp(page);
    await createCorePlan(page);
    await startDay(page, 1, /^Friday — Full Body C/);

    const plank = card(page, 'Side Plank');
    await expand(plank, /Side Plank/);
    await plank.getByRole('button', { name: /Time set 1/ }).click();
    const timer = page.locator('.hold-timer');
    await expect(timer).toContainText('Get ready · Left');
    await page.clock.fastForward('00:06');
    await expect(timer).toContainText('Stop');
    await page.clock.fastForward('00:46');
    await expect(timer).toContainText('Switch sides · Right next');
    await timer.getByRole('button', { name: 'Start now' }).click();
    await page.clock.fastForward('00:46');

    const logged = page.locator('.set-logged');
    await expect(logged.getByRole('timer')).toHaveText(/Rest/);
    await expect(logged.getByLabel('Left s', { exact: true }).last()).toHaveValue('45');
    await logged.getByRole('button', { name: 'RIR 2', exact: true }).click();
    await closeSetSheet(page);
    await skipRest(page);

    const sessions = await readRows<{
      results: { exerciseId: string; sets: Record<string, unknown>[] }[];
    }>(page, 'sessions');
    const result = sessions[0]!.results.find((r) => r.exerciseId === 'side-plank')!;
    expect(result.sets[0]).toMatchObject({
      completed: true,
      durationLeft: 45,
      durationRight: 45,
      rir: 2,
    });
  });

  test('Tuesday interval walk auto-advances on a fake clock and logs the walk', async ({
    page,
  }) => {
    await page.clock.install();
    await freshApp(page);
    await createCorePlan(page);
    await startDay(page, 1, /^Tuesday — Japanese Interval Walking/);

    const walk = card(page, 'Japanese Interval Walking');
    await expand(walk, /Japanese Interval Walking/);
    const title = walk.locator('.interval-title');
    await walk.getByRole('button', { name: 'Start walk' }).click();
    await expect(title).toHaveText('Slow 1 of 5');
    await expect(walk.getByRole('timer')).toHaveText(/^(3:00|2:5\d)$/);

    await page.clock.fastForward('03:01');
    await expect(title).toHaveText('Fast 1 of 5');
    await page.clock.fastForward('03:00');
    await expect(title).toHaveText('Slow 2 of 5');

    // Pause excludes time; resume carries on from the same segment.
    await walk.getByRole('button', { name: 'Pause' }).click();
    await expect(walk.getByText('Paused')).toBeVisible();
    await page.clock.fastForward('10:00');
    await expect(title).toHaveText('Slow 2 of 5');
    await walk.getByRole('button', { name: 'Resume' }).click();

    await page.clock.fastForward('24:00');
    await expect(title).toHaveText('Cool-down');
    await page.clock.fastForward('05:00');

    // At 35:00 the log form opens on its own.
    const form = walk.locator('form.interval-form');
    await expect(form).toBeVisible();
    await form.getByLabel(/Fast speed/).fill('4.2');
    await form.getByLabel(/Slow speed/).fill('3');
    await form.getByLabel('Incline %').fill('2');
    await form.getByLabel(/Distance/).fill('2.1');
    await form.getByLabel('Avg HR (bpm)').fill('118');
    await form.getByLabel('Max HR (bpm)').fill('142');
    await form.getByRole('button', { name: /Complete walk/ }).click();
    // Completing the walk collapses its card like any finished exercise.
    await expand(walk, /Japanese Interval Walking/);
    await expect(walk.getByText(/Walk logged/)).toBeVisible();

    const sessions = await readRows<{
      results: {
        exerciseId: string;
        completed: boolean;
        sets: {
          isWarmUp: boolean;
          completed: boolean;
          avgHeartRate?: number | null;
          maxHeartRate?: number | null;
          workSpeed?: number | null;
          distanceMeters?: number | null;
          intervalLog?: { segment: string; index: number; endedAt: string | null }[];
        }[];
      }[];
    }>(page, 'sessions');
    const result = sessions[0]!.results.find((r) => r.exerciseId === 'japanese-interval-walk')!;
    expect(result.completed).toBe(true);
    const set = result.sets.find((s) => !s.isWarmUp)!;
    expect(set).toMatchObject({ completed: true, avgHeartRate: 118, maxHeartRate: 142 });
    expect(set.workSpeed).toBe(4.2);
    expect(set.distanceMeters).toBe(Math.round(2.1 * 1609.344));
    const log = set.intervalLog ?? [];
    expect(log.every((e) => e.endedAt != null)).toBe(true);
    expect(log.filter((e) => e.segment === 'work').map((e) => e.index)).toEqual([1, 2, 3, 4, 5]);
    expect(log.at(-1)?.segment).toBe('coolDown');
  });

  test('adds a body-composition measurement with derived fields', async ({ page }) => {
    await freshApp(page);
    await page.getByRole('link', { name: 'Progress', exact: true }).click();
    const bodyCard = page.locator('#body-composition');
    await bodyCard.scrollIntoViewIfNeeded();
    await expect(bodyCard.getByText(/Baseline/)).toBeVisible();
    await bodyCard.getByRole('button', { name: /Add measurement/ }).click();

    const sheet = page.getByRole('dialog', { name: 'Add measurement' });
    await sheet.locator('input[name="date"]').fill('2026-12-17');
    await sheet.locator('input[name="weight"]').fill('200');
    await sheet.locator('input[name="bodyFatPercent"]').fill('15');
    await sheet.locator('input[name="waistCm"]').fill('90');
    // Fat mass, fat-free weight, BMI and waist-to-height fill in by themselves.
    await expect(sheet.locator('input[name="fatMass"]')).toHaveValue('30');
    await expect(sheet.locator('input[name="fatFreeMass"]')).toHaveValue('170');
    await sheet.getByRole('button', { name: /Save measurement/ }).click();
    await expect(sheet).toBeHidden();

    await expect(bodyCard.getByText('1 measurement')).toBeVisible();
    const rows = await readRows<{
      date: string;
      source: string;
      weight: number | null;
      fatMass: number | null;
      waistToHeight: number | null;
    }>(page, 'bodyComposition');
    expect(rows.map((r) => r.source).sort()).toEqual(['baseline', 'manual']);
    const added = rows.find((r) => r.source === 'manual')!;
    expect(added).toMatchObject({ date: '2026-12-17', weight: 200, fatMass: 30 });
    expect(added.waistToHeight).toBeCloseTo(0.45, 2);
  });
});

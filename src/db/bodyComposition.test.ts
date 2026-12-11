import { beforeEach, describe, expect, it } from 'vitest';
import { db } from './db';
import {
  BASELINE_BODY_COMPOSITION,
  BODY_COMPOSITION_BASELINE_ID,
  addBodyComposition,
  convertMass,
  deleteBodyComposition,
  ensureBodyCompositionBaseline,
  getBodyComposition,
  inUnit,
  listBodyComposition,
  updateBodyComposition,
  upsertBodyCompositionBySource,
  weeklyAverages,
} from './bodyComposition';
import { ensureSeeded, updateSettings } from './repository';
import { buildBackup, restoreBackup } from '@/utils/backup';
import { SCHEMA_VERSION, backupFileSchema } from '@/types';

async function reset() {
  await Promise.all([
    db.plans.clear(),
    db.sessions.clear(),
    db.settings.clear(),
    db.meta.clear(),
    db.bodyComposition.clear(),
  ]);
}

describe('body composition repository', () => {
  beforeEach(reset);

  it('adds, lists oldest first, updates and deletes measurements', async () => {
    const later = await addBodyComposition({ date: '2026-12-20', unit: 'lb', weight: 199 });
    const earlier = await addBodyComposition({
      date: '2026-12-17',
      unit: 'lb',
      weight: 200,
      waistCm: 92.5,
    });
    expect(later.schemaVersion).toBe(SCHEMA_VERSION);
    expect(later.source).toBe('manual');
    expect(later.bodyFatPercent).toBeNull();
    expect((await listBodyComposition()).map((r) => r.id)).toEqual([earlier.id, later.id]);

    const updated = await updateBodyComposition(later.id, { bodyFatPercent: 15.8 });
    expect(updated).toMatchObject({ weight: 199, bodyFatPercent: 15.8 });
    expect((await getBodyComposition(later.id))!.bodyFatPercent).toBe(15.8);
    expect(await updateBodyComposition('missing', { weight: 1 })).toBeUndefined();

    await deleteBodyComposition(earlier.id);
    expect((await listBodyComposition()).map((r) => r.id)).toEqual([later.id]);
  });

  it('upserts Health Connect readings by their record id instead of duplicating them', async () => {
    const first = await upsertBodyCompositionBySource({
      date: '2026-12-15',
      unit: 'kg',
      weight: 90.9,
      healthConnectId: 'hc-1',
    });
    const again = await upsertBodyCompositionBySource({
      date: '2026-12-15',
      unit: 'kg',
      weight: 90.7,
      healthConnectId: 'hc-1',
    });
    expect(again.id).toBe(first.id);
    expect(again.source).toBe('healthConnect');
    expect(await db.bodyComposition.count()).toBe(1);
    expect((await listBodyComposition())[0]!.weight).toBe(90.7);
  });

  it('converts kept mass fields when a re-import arrives in another unit', async () => {
    const first = await upsertBodyCompositionBySource({
      date: '2026-12-15',
      unit: 'lb',
      weight: 200,
      healthConnectId: 'hc-2',
    });
    await updateBodyComposition(first.id, { muscleMass: 160 });
    const again = await upsertBodyCompositionBySource({
      date: '2026-12-15',
      unit: 'kg',
      weight: 90.7,
      healthConnectId: 'hc-2',
    });
    expect(again.unit).toBe('kg');
    expect(again.weight).toBe(90.7);
    expect(again.muscleMass).toBe(convertMass(160, 'lb', 'kg'));
  });

  it('converts mass fields between units and leaves the rest alone', () => {
    expect(convertMass(200.4, 'lb', 'kg')).toBe(90.9);
    expect(convertMass(90.9, 'kg', 'lb')).toBe(200.4);
    const kg = inUnit(BASELINE_BODY_COMPOSITION, 'kg');
    expect(kg).toMatchObject({
      unit: 'kg',
      weight: 90.9,
      fatMass: 14.6,
      fatFreeMass: 76.2,
      muscleMass: 72.5,
      bodyFatPercent: 16.1,
      waistCm: 93,
      bmr: 2017,
    });
    expect(inUnit(BASELINE_BODY_COMPOSITION, 'lb')).toBe(BASELINE_BODY_COMPOSITION);
  });

  it('averages each metric per Monday-start week over the entries that recorded it', () => {
    const weeks = weeklyAverages(
      [
        { date: '2026-12-14', unit: 'lb', weight: 200, waistCm: 93 },
        { date: '2026-12-16', unit: 'lb', weight: 199 },
        { date: '2026-12-20', unit: 'kg', weight: 90 }, // Sunday: same week
        { date: '2026-12-21', unit: 'lb', weight: 198, bodyFatPercent: 15.9 },
      ],
      'lb',
    );
    expect(weeks.map((w) => [w.weekStart, w.count])).toEqual([
      ['2026-12-14', 3],
      ['2026-12-21', 1],
    ]);
    expect(weeks[0]!.averages.weight).toBeCloseTo((200 + 199 + 198.4) / 3, 2);
    expect(weeks[0]!.averages.waistCm).toBe(93);
    expect(weeks[0]!.averages.bodyFatPercent).toBeNull();
    expect(weeks[1]!.averages).toMatchObject({ weight: 198, bodyFatPercent: 15.9 });
    expect(weeklyAverages([], 'kg')).toEqual([]);
  });
});

describe('body composition baseline seed', () => {
  beforeEach(reset);

  it('seeds the 10 Dec 2026 baseline once, in lb by default', async () => {
    await ensureSeeded();
    await ensureSeeded();
    const rows = await listBodyComposition();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: BODY_COMPOSITION_BASELINE_ID,
      date: '2026-12-10',
      unit: 'lb',
      weight: 200.4,
      bodyFatPercent: 16.1,
      fatMass: 32.2,
      fatFreeMass: 168,
      muscleMass: 159.8,
      skeletalMusclePercent: 54.2,
      bmi: 22.7,
      visceralFat: 5,
      bmr: 2017,
      waistCm: 93,
      waistToHeight: 0.465,
      heightCm: 200,
      source: 'baseline',
    });
  });

  it('converts the baseline to kg for a kg user', async () => {
    await ensureSeeded();
    await db.bodyComposition.clear();
    await db.meta.delete('bodyCompositionBaselineSeeded');
    await updateSettings({ weightUnit: 'kg' });
    await ensureSeeded();
    expect((await listBodyComposition())[0]).toMatchObject({ unit: 'kg', weight: 90.9 });
  });

  it('never recreates a baseline the user deleted', async () => {
    await ensureSeeded();
    await deleteBodyComposition(BODY_COMPOSITION_BASELINE_ID);
    expect(await ensureBodyCompositionBaseline('lb')).toBe(false);
    await ensureSeeded();
    expect(await listBodyComposition()).toEqual([]);
  });
});

describe('body composition in backups', () => {
  beforeEach(reset);

  it('round-trips measurements through a JSON backup', async () => {
    await ensureSeeded();
    const extra = await addBodyComposition({ date: '2026-12-17', unit: 'lb', weight: 199.6 });
    const backup = JSON.parse(JSON.stringify(await buildBackup()));
    expect(backup.bodyComposition).toHaveLength(2);
    await db.bodyComposition.clear();
    await restoreBackup(backup);
    expect((await listBodyComposition()).map((r) => r.id)).toEqual([
      BODY_COMPOSITION_BASELINE_ID,
      extra.id,
    ]);
  });

  it('imports a pre-v8 backup without the field and keeps local measurements', async () => {
    await ensureSeeded();
    const backup = JSON.parse(JSON.stringify(await buildBackup()));
    delete backup.bodyComposition;
    backup.schemaVersion = 7;
    expect(backupFileSchema.safeParse(backup).success).toBe(true);
    await restoreBackup(backup);
    expect(await db.bodyComposition.count()).toBe(1);
  });

  it('rejects duplicate measurement ids without changing anything', async () => {
    await ensureSeeded();
    const backup = JSON.parse(JSON.stringify(await buildBackup()));
    backup.bodyComposition = [backup.bodyComposition[0], backup.bodyComposition[0]];
    await expect(restoreBackup(backup)).rejects.toThrow(/duplicate bodyComposition IDs/);
    expect(await db.bodyComposition.count()).toBe(1);
  });
});

import { beforeEach, expect, it } from 'vitest';
import { db } from './db';
import { ensureSeeded, getSettings, updateSettings } from './repository';
import { migrateRecord } from './migrations';
import { makeSettings } from '@/test/factories';
import { SCHEMA_VERSION, userSettingsSchema } from '@/types';
import { buildBackup, restoreBackup } from '@/utils/backup';

beforeEach(async () => {
  await Promise.all([db.settings.clear(), db.plans.clear(), db.sessions.clear(), db.meta.clear()]);
});

it('migrates older installations and backup settings without requesting permission', async () => {
  const { keepScreenOn: _wake, notifyOnRestEnd: _notify, ...old } = makeSettings();
  const migrated = migrateRecord({ ...old, schemaVersion: 4 });
  expect(migrated).toMatchObject({
    schemaVersion: SCHEMA_VERSION,
    keepScreenOn: false,
    notifyOnRestEnd: false,
  });
  expect(userSettingsSchema.parse(old)).toMatchObject({
    keepScreenOn: false,
    notifyOnRestEnd: false,
  });
  await db.settings.put({ ...old, schemaVersion: 4 } as ReturnType<typeof makeSettings>);
  await ensureSeeded();
  expect(await getSettings()).toMatchObject({ keepScreenOn: false, notifyOnRestEnd: false });
});

it('persists opt-ins and includes them in a backup round trip', async () => {
  await ensureSeeded();
  await updateSettings({ keepScreenOn: true, notifyOnRestEnd: true });
  const backup = await buildBackup();
  await updateSettings({ keepScreenOn: false, notifyOnRestEnd: false });
  await restoreBackup(backup);
  expect(await getSettings()).toMatchObject({ keepScreenOn: true, notifyOnRestEnd: true });
});

it('defaults watch auto-send and debug logging on for older settings and backups', async () => {
  const { autoSendToWatch: _auto, debugLogging: _debug, ...old } = makeSettings();
  expect(migrateRecord({ ...old, schemaVersion: 6 })).toMatchObject({
    schemaVersion: SCHEMA_VERSION,
    autoSendToWatch: true,
    debugLogging: true,
  });
  expect(userSettingsSchema.parse(old)).toMatchObject({
    autoSendToWatch: true,
    debugLogging: true,
  });
  await db.settings.put({ ...old, schemaVersion: 6 } as ReturnType<typeof makeSettings>);
  await ensureSeeded();
  expect(await getSettings()).toMatchObject({ autoSendToWatch: true, debugLogging: true });
});

it('keeps watch auto-send and debug logging choices through a backup round trip', async () => {
  await ensureSeeded();
  await updateSettings({ autoSendToWatch: false, debugLogging: false });
  const backup = await buildBackup();
  expect(backup.settings[0]).toMatchObject({ autoSendToWatch: false, debugLogging: false });
  await updateSettings({ autoSendToWatch: true, debugLogging: true });
  await restoreBackup(JSON.parse(JSON.stringify(backup)));
  expect(await getSettings()).toMatchObject({ autoSendToWatch: false, debugLogging: false });
});

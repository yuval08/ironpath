import { useEffect, useMemo } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/db';
import { healthConnectSupported, syncToHealthConnect } from '@/utils/healthConnect';
import type { WorkoutSession } from '@/types';

/** Settle time after the last change, so a burst of saves at Finish triggers one sync. */
export const HEALTH_CONNECT_SYNC_DELAY_MS = 3000;

/**
 * Automatic Health Connect sync: whenever a session is completed or edited after
 * completion (on the phone or imported from the watch), or a body-composition entry
 * changes, the changed rows are written. Mounted once in AppDataProvider; does nothing
 * in the browser or while "Sync to Health Connect" is off.
 */
export function useHealthConnectAutoSync({
  ready,
  enabled,
  sessions,
}: {
  ready: boolean;
  enabled: boolean;
  sessions: WorkoutSession[];
}): void {
  const active = ready && enabled && healthConnectSupported();
  const sessionKey = useMemo(
    () =>
      active
        ? sessions
            .filter((s) => s.status === 'completed')
            .map((s) => `${s.id}:${s.updatedAt}`)
            .join('|')
        : '',
    [active, sessions],
  );
  const bodyKey = useLiveQuery(
    async () => {
      if (!active) return '';
      const rows = await db.bodyComposition.toArray();
      return rows.map((r) => `${r.id}:${r.updatedAt}`).join('|');
    },
    [active],
    '',
  );

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => {
      void syncToHealthConnect().catch((error: unknown) =>
        console.error('[health-connect] automatic sync failed', error),
      );
    }, HEALTH_CONNECT_SYNC_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, sessionKey, bodyKey]);
}

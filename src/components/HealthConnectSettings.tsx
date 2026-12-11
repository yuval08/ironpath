import { useCallback, useEffect, useRef, useState } from 'react';
import { HeartPulse } from 'lucide-react';
import { useAppData } from '@/state/AppDataProvider';
import { useToast } from '@/state/ToastProvider';
import { updateSettings } from '@/db/repository';
import {
  HEALTH_CONNECT_PERMISSIONS,
  HEALTH_CONNECT_PRIVACY,
  healthConnectStatus,
  healthConnectSupported,
  importBodyCompositionFromHealthConnect,
  openHealthConnectInstall,
  openHealthConnectSettings,
  requestHealthConnectAccess,
  syncToHealthConnect,
} from '@/utils/healthConnect';
import type {
  HealthConnectImportResult,
  HealthConnectStatus,
  HealthConnectSyncResult,
} from '@/utils/healthConnect';

const AVAILABILITY: Record<HealthConnectStatus['status'], string> = {
  available: 'Health Connect is available on this phone.',
  notInstalled: 'Health Connect is not installed. Install it from the Play Store to sync.',
  updateRequired: 'Health Connect needs an update before Ironpath can use it.',
  unsupported: 'Health Connect is not supported on this phone.',
};

export function syncMessage(result: HealthConnectSyncResult): string {
  switch (result.outcome) {
    case 'disabled':
      return 'Turn on "Sync to Health Connect" first.';
    case 'unsupported':
    case 'unavailable':
      return 'Health Connect is not available.';
    case 'noPermission':
      return 'Grant Ironpath access in Health Connect first.';
    default: {
      const parts = [
        `${result.sessions} workout${result.sessions === 1 ? '' : 's'}`,
        `${result.bodyComposition} body-composition entr${result.bodyComposition === 1 ? 'y' : 'ies'}`,
      ];
      const failed = result.failed ? ` ${result.failed} failed.` : '';
      const missing = result.missing.length ? ' Some data types are not permitted.' : '';
      return `Synced ${parts.join(' and ')} to Health Connect.${failed}${missing}`;
    }
  }
}

export function importMessage(result: HealthConnectImportResult): string {
  if (result.outcome === 'noPermission') return 'Allow Ironpath to read weight or body fat first.';
  if (result.outcome !== 'imported') return 'Health Connect is not available.';
  if (result.imported === 0) return 'No weight or body-fat readings in the last 90 days.';
  return `Imported ${result.imported} day${result.imported === 1 ? '' : 's'} of weight and body fat.`;
}

/** Settings → Health Connect. Renders nothing outside the phone APK. */
export function HealthConnectSettings() {
  const { settings } = useAppData();
  const { toast } = useToast();
  const [status, setStatus] = useState<HealthConnectStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const supported = healthConnectSupported();

  const refresh = useCallback(async () => {
    const next = await healthConnectStatus();
    if (mounted.current) setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (!supported) return;
    void refresh();
    // Coming back from Health Connect's own screens may have changed access.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [supported, refresh]);

  if (!supported || !settings) return null;

  const available = status?.status === 'available';
  const granted = status?.granted ?? [];
  const allGranted = HEALTH_CONNECT_PERMISSIONS.every((p) => granted.includes(p));
  const enabled = settings.healthConnectSync === true;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(`Health Connect: ${(error as Error).message}`);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const grant = () =>
    run(async () => {
      const next = await requestHealthConnectAccess();
      if (mounted.current) setStatus(next);
    });

  const toggle = (on: boolean) =>
    run(async () => {
      if (on && !granted.some((p) => p.startsWith('write'))) {
        const next = await requestHealthConnectAccess();
        if (mounted.current) setStatus(next);
        if (!next.granted.some((p) => p.startsWith('write'))) {
          toast('Health Connect access was not granted.');
          return;
        }
      }
      await updateSettings({ healthConnectSync: on });
    });

  const syncNow = () =>
    run(async () => {
      toast(syncMessage(await syncToHealthConnect({ force: true })));
    });

  const importNow = () =>
    run(async () => {
      let current = status ?? (await refresh());
      if (!current.granted.includes('readWeight') && !current.granted.includes('readBodyFat')) {
        current = await requestHealthConnectAccess();
        if (mounted.current) setStatus(current);
      }
      toast(importMessage(await importBodyCompositionFromHealthConnect()));
    });

  return (
    <div className="card">
      <div className="card-title">
        <div className="row tight">
          <HeartPulse size={17} />
          <h3>Health Connect</h3>
        </div>
        {status && (
          <span className={`pill ${available ? (allGranted ? 'green' : 'yellow') : 'yellow'}`}>
            {available ? (allGranted ? 'Connected' : 'Partial access') : 'Unavailable'}
          </span>
        )}
      </div>
      <p className="muted tiny" style={{ marginTop: 0 }}>
        {status ? AVAILABILITY[status.status] : 'Checking Health Connect…'}
        {available &&
          ` Ironpath has ${granted.length} of ${HEALTH_CONNECT_PERMISSIONS.length} permissions.`}
      </p>

      {(status?.status === 'notInstalled' || status?.status === 'updateRequired') && (
        <button
          className="btn block"
          disabled={busy}
          onClick={() => void run(openHealthConnectInstall)}
        >
          {status.status === 'notInstalled' ? 'Install Health Connect' : 'Update Health Connect'}
        </button>
      )}

      {available && (
        <div className="stack">
          <div className="switch">
            <span>Sync to Health Connect</span>
            <input
              type="checkbox"
              aria-label="Sync to Health Connect"
              checked={enabled}
              disabled={busy}
              onChange={(e) => void toggle(e.target.checked)}
            />
          </div>
          <p className="muted tiny" style={{ margin: 0 }}>
            Completed workouts and interval walks (with distance and watch heart rate) and your
            body-composition entries are written automatically. Re-syncing updates the same records;
            it never adds duplicates.
          </p>
          {!allGranted && (
            <button className="btn block" disabled={busy} onClick={() => void grant()}>
              Grant access
            </button>
          )}
          <button className="btn block" disabled={busy || !enabled} onClick={() => void syncNow()}>
            Sync now
          </button>
          <button className="btn block" disabled={busy} onClick={() => void importNow()}>
            Import weight &amp; body fat
          </button>
          <button
            className="btn block ghost"
            disabled={busy}
            onClick={() => void run(openHealthConnectSettings)}
          >
            Manage access in Health Connect
          </button>
        </div>
      )}

      <details style={{ marginTop: 10 }}>
        <summary className="muted tiny">Privacy: what Ironpath shares with Health Connect</summary>
        {HEALTH_CONNECT_PRIVACY.map((paragraph) => (
          <p key={paragraph} className="muted tiny">
            {paragraph}
          </p>
        ))}
      </details>
    </div>
  );
}

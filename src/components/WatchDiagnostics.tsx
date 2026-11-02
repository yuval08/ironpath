import { useCallback, useEffect, useRef, useState } from 'react';
import { WatchLink, watchLinkSupported } from '@/utils/watchLink';
import { DIAGNOSTICS_RETENTION, exportDiagnostics, loadDiagnostics } from '@/watch/diagnostics';
import { updateSettings } from '@/db/repository';
import { useAppData } from '@/state/AppDataProvider';
import type { DiagnosticsView } from '@/watch/diagnostics';

const time = (at: number | null) => (at ? new Date(at).toLocaleString() : 'never');

/** Delivery diagnostics kept on both devices; exported only when the user asks. */
export function WatchDiagnostics() {
  const { settings } = useAppData();
  const [view, setView] = useState<DiagnosticsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const mounted = useRef(true);
  const reload = useCallback(async () => {
    try {
      const next = await loadDiagnostics(100);
      if (mounted.current) setView(next);
    } catch {
      if (mounted.current) setMessage('Diagnostics are unavailable in this app version.');
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (watchLinkSupported()) void reload();
    return () => {
      mounted.current = false;
    };
  }, [reload]);
  if (!watchLinkSupported()) return null;

  const fetchFromWatch = async () => {
    setBusy(true);
    try {
      const { requested, reason } = await WatchLink.requestWatchDiagnostics();
      setMessage(
        requested
          ? 'Requested watch events. They appear here once the watch replies.'
          : reason === 'legacyWatch'
            ? 'Update the watch app to 0.5.0 to retrieve its diagnostics.'
            : 'No watch is connected.',
      );
      if (requested) window.setTimeout(() => void reload(), 2000);
    } catch {
      setMessage('Could not reach the watch. Retry when it is connected.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const exportAll = async () => {
    setBusy(true);
    setMessage('Collecting watch events…');
    try {
      setMessage(`Exported ${await exportDiagnostics()}.`);
    } catch {
      setMessage('Could not export diagnostics. Please try again.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const summary = view?.summary;
  const debug = settings?.debugLogging ?? summary?.debug ?? true;
  const retention = debug ? DIAGNOSTICS_RETENTION.debug : DIAGNOSTICS_RETENTION.essential;
  return (
    <section className="card">
      <h3>Watch sync diagnostics</h3>
      <p className="muted tiny">
        The last {retention.events} events per device for up to {retention.days} days, kept on this
        phone. Nothing is uploaded.
      </p>
      {settings && (
        <>
          <div className="switch">
            <label htmlFor="debug-logging">Debug logging (phone + watch)</label>
            <input
              id="debug-logging"
              type="checkbox"
              checked={settings.debugLogging ?? true}
              onChange={(event) =>
                void updateSettings({ debugLogging: event.target.checked }).catch(() =>
                  setMessage('Could not update debug logging. Please try again.'),
                )
              }
            />
          </div>
          <p className="muted tiny">
            Records detailed sync, rest and app events on both devices and keeps a longer history.
            Turn it on when something goes wrong, then export diagnostics.
          </p>
        </>
      )}
      {summary && (
        <ul className="tiny">
          <li>
            Phone: {summary.phone.count} events since {time(summary.phone.oldestAt)}
          </li>
          <li>
            Watch: {summary.watch.count} events, last retrieved{' '}
            {time(summary.watch.lastRetrievedAt)}
          </li>
        </ul>
      )}
      <div className="row tight">
        <button className="btn small" disabled={busy} onClick={() => void fetchFromWatch()}>
          Fetch from watch
        </button>
        <button className="btn small" disabled={busy} onClick={() => void exportAll()}>
          Export diagnostics
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {view && view.events.length > 0 && (
        <details>
          <summary>Latest {view.events.length} events</summary>
          <ol className="tiny" style={{ paddingLeft: 18 }}>
            {view.events.map((event) => (
              <li key={`${event.device}:${event.id}`}>
                {new Date(event.at).toLocaleTimeString()} · {event.device} · {event.type}
                {Object.keys(event.data).length > 0 && (
                  <span className="muted"> {JSON.stringify(event.data).slice(0, 160)}</span>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

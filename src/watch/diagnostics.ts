import { format } from 'date-fns';
import { version as appVersion } from '../../package.json';
import { triggerDownload } from '@/utils/excelExport';
import { WatchLink, watchCompat, watchLinkSupported } from '@/utils/watchLink';
import type { DiagnosticsSummary, WatchCompat } from '@/utils/watchLink';
import { WATCH_PROTOCOLS } from './protocol';
import type { DiagnosticEvent } from './protocol';

export interface DiagnosticsView {
  events: DiagnosticEvent[];
  summary: DiagnosticsSummary;
}

const EMPTY: DiagnosticsView = {
  events: [],
  summary: {
    phone: { count: 0, oldestAt: null },
    watch: { count: 0, oldestAt: null, lastRetrievedAt: null },
  },
};

/** Native retention per device: debug logging on / off (wear-link Diagnostics). */
export const DIAGNOSTICS_RETENTION = {
  debug: { events: 5000, days: 30 },
  essential: { events: 500, days: 14 },
} as const;
/** Both devices at debug retention. */
const MAX_EVENTS = 2 * DIAGNOSTICS_RETENTION.debug.events;

/** Newest first, bounded natively to 500 per device and 14 days (5000 and 30 with debug logging). */
export async function loadDiagnostics(limit = 500): Promise<DiagnosticsView> {
  if (!watchLinkSupported()) return EMPTY;
  return WatchLink.diagnostics({ limit: Math.min(MAX_EVENTS, Math.max(1, limit)) });
}

/** Never throws: diagnostics must not break the workflow they describe. */
export async function recordJsDiagnostic(
  type: `js.${string}`,
  fields: { sessionId?: string; timerId?: string; data?: object } = {},
): Promise<void> {
  if (!watchLinkSupported()) return;
  try {
    await WatchLink.recordDiagnostic({ type, ...fields });
  } catch {
    /* Older native builds have no diagnostics store. */
  }
}

/** Mirrors Settings → Debug logging; on until the settings row is read (its default). */
let debugLogging = true;
/** The value last handed to native in this JS context. */
let nativeDebug: boolean | undefined;

export function debugLoggingEnabled(): boolean {
  return debugLogging;
}

/**
 * Applies Settings → Debug logging on startup and on every change: gates
 * {@link recordDebugDiagnostic} and switches native verbose logging and retention on
 * the phone and, through it, the watch. Never throws.
 */
export async function applyDebugLogging(enabled: boolean): Promise<void> {
  debugLogging = enabled;
  if (!watchLinkSupported() || nativeDebug === enabled) return;
  nativeDebug = enabled;
  try {
    await WatchLink.setDebugLogging({ enabled });
  } catch {
    // Older native builds have no switch; retry on the next change or launch.
    nativeDebug = undefined;
  }
}

/** A verbose trace, recorded only while debug logging is on. Keep `data` small. */
export function recordDebugDiagnostic(
  type: `js.debug.${string}`,
  fields: { sessionId?: string; timerId?: string; data?: object } = {},
): Promise<void> {
  if (!debugLogging) return Promise.resolve();
  return recordJsDiagnostic(type, fields);
}

export interface WatchFetchResult {
  requested: boolean;
  reason: string;
  /** Watch events added to the phone's store while waiting. */
  added: number;
}

/**
 * Asks the watch for its newest events and waits (up to `timeoutMs`) until they stop
 * arriving, so an export carries both devices. Never throws.
 */
export async function fetchWatchEvents(timeoutMs = 8000, stepMs = 500): Promise<WatchFetchResult> {
  if (!watchLinkSupported()) return { requested: false, reason: 'unsupported', added: 0 };
  try {
    const before = (await WatchLink.diagnostics({ limit: 1 })).summary.watch;
    const answer = await WatchLink.requestWatchDiagnostics();
    if (!answer?.requested)
      return { requested: false, reason: answer?.reason || 'unavailable', added: 0 };
    const deadline = Date.now() + timeoutMs;
    let last = before;
    let stable = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, stepMs));
      const next = (await WatchLink.diagnostics({ limit: 1 })).summary.watch;
      const arrived = next.lastRetrievedAt !== before.lastRetrievedAt;
      stable =
        next.count === last.count && next.lastRetrievedAt === last.lastRetrievedAt ? stable + 1 : 0;
      last = next;
      // The chain moves 150 events per round trip; two quiet polls after an answer means it ended.
      if (arrived && stable >= 2) break;
    }
    return { requested: true, reason: '', added: Math.max(0, last.count - before.count) };
  } catch {
    return { requested: false, reason: 'failed', added: 0 };
  }
}

export interface DiagnosticsExport {
  format: 'ironpath-diagnostics';
  version: 1;
  exportedAt: string;
  phone: { versionName: string; versionCode: number | null; protocols: number[] };
  watch: {
    versionName: string | null;
    versionCode: number | null;
    lastRetrievedAt: number | null;
  } | null;
  compat: WatchCompat | null;
  debugLogging: boolean;
  /** Result of asking the watch for its newest events just before exporting. */
  watchFetch: WatchFetchResult | null;
  events: DiagnosticEvent[];
}

export async function buildDiagnosticsExport(
  now = new Date(),
  watchFetch: WatchFetchResult | null = null,
): Promise<DiagnosticsExport> {
  const [view, compat] = await Promise.all([loadDiagnostics(MAX_EVENTS), watchCompat()]);
  let versionCode: number | null = null;
  try {
    const { App } = await import('@capacitor/app');
    versionCode = Number((await App.getInfo()).build) || null;
  } catch {
    /* Browser builds have no native version code. */
  }
  return {
    format: 'ironpath-diagnostics',
    version: 1,
    exportedAt: now.toISOString(),
    phone: { versionName: appVersion, versionCode, protocols: [...WATCH_PROTOCOLS] },
    watch: compat?.peer
      ? {
          versionName: compat.peer.versionName,
          versionCode: compat.peer.versionCode,
          lastRetrievedAt: view.summary.watch.lastRetrievedAt,
        }
      : null,
    compat,
    debugLogging: view.summary.debug ?? debugLogging,
    watchFetch,
    events: view.events,
  };
}

/**
 * Pulls the watch's newest events first, then hands phone + watch events to the
 * existing share flow; nothing is uploaded.
 */
export async function exportDiagnostics(
  now = new Date(),
  fetchWatch: () => Promise<WatchFetchResult> = () => fetchWatchEvents(),
): Promise<string> {
  const body = await buildDiagnosticsExport(now, await fetchWatch());
  const name = `ironpath-diagnostics-${format(now, 'yyyy-MM-dd')}.json`;
  await triggerDownload(
    new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }),
    name,
  );
  return name;
}

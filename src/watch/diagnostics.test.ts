import { beforeEach, expect, it, vi } from 'vitest';
import {
  applyDebugLogging,
  debugLoggingEnabled,
  fetchWatchEvents,
  recordDebugDiagnostic,
} from './diagnostics';
import { DIAGNOSTIC_TYPES } from './protocol';

const native = vi.hoisted(() => ({
  recordDiagnostic: vi.fn(),
  setDebugLogging: vi.fn(),
  diagnostics: vi.fn(),
  requestWatchDiagnostics: vi.fn(),
}));
vi.mock('@/utils/watchLink', () => ({
  watchLinkSupported: () => true,
  watchCompat: async () => null,
  WatchLink: native,
}));

const summary = (count: number, lastRetrievedAt: number | null) => ({
  events: [],
  summary: {
    phone: { count: 1, oldestAt: 1 },
    watch: { count, oldestAt: 1, lastRetrievedAt },
  },
});

beforeEach(async () => {
  vi.resetAllMocks();
  native.recordDiagnostic.mockResolvedValue(undefined);
  native.setDebugLogging.mockResolvedValue(undefined);
  await applyDebugLogging(true);
  vi.clearAllMocks();
});

it('records debug traces only while debug logging is on', async () => {
  await recordDebugDiagnostic('js.debug.visibility', { data: { state: 'visible' } });
  expect(native.recordDiagnostic).toHaveBeenCalledWith({
    type: 'js.debug.visibility',
    data: { state: 'visible' },
  });
  await applyDebugLogging(false);
  expect(debugLoggingEnabled()).toBe(false);
  await recordDebugDiagnostic('js.debug.visibility', { data: { state: 'hidden' } });
  expect(native.recordDiagnostic).toHaveBeenCalledTimes(1);
});

it('hands the switch to native once per change, and retries after an old native build', async () => {
  await applyDebugLogging(false);
  await applyDebugLogging(false);
  expect(native.setDebugLogging).toHaveBeenCalledTimes(1);
  expect(native.setDebugLogging).toHaveBeenCalledWith({ enabled: false });
  native.setDebugLogging.mockRejectedValueOnce(new Error('not implemented'));
  await applyDebugLogging(true);
  // JS gating follows the setting even when native has no switch.
  expect(debugLoggingEnabled()).toBe(true);
  await applyDebugLogging(true);
  expect(native.setDebugLogging).toHaveBeenCalledTimes(3);
});

it('waits for the watch chain to settle before an export', async () => {
  native.requestWatchDiagnostics.mockResolvedValue({ requested: true, reason: '' });
  native.diagnostics
    .mockResolvedValueOnce(summary(10, 100)) // before
    .mockResolvedValueOnce(summary(160, 200))
    .mockResolvedValueOnce(summary(310, 300))
    .mockResolvedValueOnce(summary(320, 400))
    .mockResolvedValue(summary(320, 400));
  expect(await fetchWatchEvents(5000, 1)).toEqual({ requested: true, reason: '', added: 310 });
  expect(native.diagnostics).toHaveBeenCalledTimes(6);
});

it('exports without watch events when the watch cannot be asked', async () => {
  native.diagnostics.mockResolvedValue(summary(0, null));
  native.requestWatchDiagnostics.mockResolvedValue({ requested: false, reason: 'legacyWatch' });
  expect(await fetchWatchEvents(50, 1)).toEqual({
    requested: false,
    reason: 'legacyWatch',
    added: 0,
  });
  native.requestWatchDiagnostics.mockRejectedValue(new Error('bridge'));
  expect(await fetchWatchEvents(50, 1)).toMatchObject({ requested: false, reason: 'failed' });
});

it('lists every native event type', () => {
  for (const type of [
    'sync.outbox',
    'sync.duplicate',
    'sync.stalePeer',
    'rest.watermark',
    'diag.config',
    'debug.packet',
    'debug.flush',
    'debug.alarm',
    'debug.service',
    'debug.ambient',
    'debug.app',
    'debug.walk',
  ])
    expect(DIAGNOSTIC_TYPES).toContain(type);
});

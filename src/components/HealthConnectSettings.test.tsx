import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthConnectSettings, importMessage, syncMessage } from './HealthConnectSettings';
import { useHealthConnectAutoSync } from '@/hooks/useHealthConnectSync';
import { makeSession, makeSettings } from '@/test/factories';
import type { WorkoutSession } from '@/types';

type HookProps = { ready: boolean; enabled: boolean; sessions: WorkoutSession[] };
function Harness(props: HookProps) {
  useHealthConnectAutoSync(props);
  return null;
}

const mocks = vi.hoisted(() => ({
  supported: true,
  settings: null as unknown,
  status: vi.fn(),
  request: vi.fn(),
  sync: vi.fn(),
  importNow: vi.fn(),
  update: vi.fn(),
  toast: vi.fn(),
}));
vi.mock('@/utils/healthConnect', async (original) => ({
  ...(await original<typeof import('@/utils/healthConnect')>()),
  healthConnectSupported: () => mocks.supported,
  healthConnectStatus: mocks.status,
  requestHealthConnectAccess: mocks.request,
  syncToHealthConnect: mocks.sync,
  importBodyCompositionFromHealthConnect: mocks.importNow,
  openHealthConnectInstall: vi.fn(),
  openHealthConnectSettings: vi.fn(),
}));
vi.mock('@/state/AppDataProvider', () => ({ useAppData: () => ({ settings: mocks.settings }) }));
vi.mock('@/state/ToastProvider', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/db/repository', () => ({ updateSettings: mocks.update }));

const ALL = [
  'writeExercise',
  'writeHeartRate',
  'writeDistance',
  'writeWeight',
  'writeBodyFat',
  'writeLeanBodyMass',
  'writeBasalMetabolicRate',
  'readWeight',
  'readBodyFat',
];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.supported = true;
  mocks.settings = makeSettings({ healthConnectSync: false });
  mocks.status.mockResolvedValue({ status: 'available', granted: [] });
  mocks.request.mockResolvedValue({ status: 'available', granted: ALL });
  mocks.update.mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;

describe('Settings → Health Connect', () => {
  it('renders nothing in the browser', async () => {
    mocks.supported = false;
    await act(async () => root.render(<HealthConnectSettings />));
    expect(host.textContent).toBe('');
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('offers the install prompt when Health Connect is missing', async () => {
    mocks.status.mockResolvedValue({ status: 'notInstalled', granted: [] });
    await act(async () => root.render(<HealthConnectSettings />));
    expect(button('Install Health Connect')).toBeDefined();
    expect(host.textContent).toContain('Privacy');
  });

  it('asks for access before turning sync on', async () => {
    await act(async () => root.render(<HealthConnectSettings />));
    expect(host.textContent).toContain('0 of 9 permissions');
    const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => toggle.click());
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith({ healthConnectSync: true });
  });

  it('does not turn sync on when access is refused', async () => {
    mocks.request.mockResolvedValue({ status: 'available', granted: [] });
    await act(async () => root.render(<HealthConnectSettings />));
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith('Health Connect access was not granted.');
  });

  it('Sync now forces a full re-send and imports weight & body fat', async () => {
    mocks.settings = makeSettings({ healthConnectSync: true });
    mocks.status.mockResolvedValue({ status: 'available', granted: ALL });
    mocks.sync.mockResolvedValue({
      outcome: 'synced',
      sessions: 3,
      bodyComposition: 1,
      failed: 0,
      missing: [],
    });
    mocks.importNow.mockResolvedValue({ outcome: 'imported', imported: 2 });
    await act(async () => root.render(<HealthConnectSettings />));
    await act(async () => button('Sync now').click());
    expect(mocks.sync).toHaveBeenCalledWith({ force: true });
    expect(mocks.toast).toHaveBeenCalledWith(
      'Synced 3 workouts and 1 body-composition entry to Health Connect.',
    );
    await act(async () => button('Import weight & body fat').click());
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith('Imported 2 days of weight and body fat.');
  });

  it('messages', () => {
    expect(
      syncMessage({ outcome: 'disabled', sessions: 0, bodyComposition: 0, failed: 0, missing: [] }),
    ).toContain('Turn on');
    expect(importMessage({ outcome: 'imported', imported: 0 })).toContain('No weight');
  });
});

describe('useHealthConnectAutoSync', () => {
  it('syncs after completed sessions change, only when enabled on the phone', async () => {
    vi.useFakeTimers();
    mocks.sync.mockResolvedValue({});
    const sessions = [makeSession({ id: 'a' })];
    const rerender = (props: HookProps) => act(async () => root.render(<Harness {...props} />));
    await rerender({ ready: true, enabled: false, sessions });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.sync).not.toHaveBeenCalled();

    await rerender({ ready: true, enabled: true, sessions });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.sync).toHaveBeenCalledTimes(1);

    await rerender({
      ready: true,
      enabled: true,
      sessions: [makeSession({ id: 'a', updatedAt: '2026-12-20T00:00:00.000Z' })],
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.sync).toHaveBeenCalledTimes(2);

    mocks.supported = false;
    await rerender({ ready: true, enabled: true, sessions: [makeSession({ id: 'b' })] });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.sync).toHaveBeenCalledTimes(2);
  });
});

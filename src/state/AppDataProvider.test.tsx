import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/db';
import { AppDataProvider, useAppData } from './AppDataProvider';

const watch = vi.hoisted(() => ({
  reconcileWatchInbox: vi.fn(),
  releaseStaleFreeze: vi.fn(),
  recordJsDiagnostic: vi.fn(),
}));
vi.mock('@/watch/transport', () => ({
  reconcileWatchInbox: watch.reconcileWatchInbox,
  releaseStaleFreeze: watch.releaseStaleFreeze,
}));
vi.mock('@/watch/diagnostics', () => ({
  recordJsDiagnostic: watch.recordJsDiagnostic,
  recordDebugDiagnostic: () => Promise.resolve(),
  applyDebugLogging: () => Promise.resolve(),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let cleanup: (() => Promise<void>) | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  watch.releaseStaleFreeze.mockResolvedValue(undefined);
  watch.recordJsDiagnostic.mockResolvedValue(undefined);
  await Promise.all([db.plans.clear(), db.settings.clear(), db.sessions.clear(), db.meta.clear()]);
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

function Probe() {
  const { ready, startupError } = useAppData();
  return <p>{startupError ? `error: ${startupError.message}` : ready ? 'ready' : 'loading'}</p>;
}

async function renderProvider() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () =>
    root.render(
      <AppDataProvider>
        <Probe />
      </AppDataProvider>,
    ),
  );
  return host;
}

/** Renders flush only when act() ends, so poll in short act() steps. */
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
}

describe('startup does not wait on the watch', () => {
  it('becomes ready while the watch reconcile is still running', async () => {
    watch.reconcileWatchInbox.mockReturnValue(new Promise(() => {}));
    const host = await renderProvider();
    await until(() => host.textContent === 'ready');
    expect(host.textContent).toBe('ready');
    expect(watch.releaseStaleFreeze).toHaveBeenCalledWith('');
  });

  it('logs a failed watch reconcile instead of showing the database recovery screen', async () => {
    watch.reconcileWatchInbox.mockRejectedValue(new Error('inspectWorkout failed'));
    const host = await renderProvider();
    await until(() => watch.recordJsDiagnostic.mock.calls.length > 0);
    expect(watch.recordJsDiagnostic).toHaveBeenCalledWith('js.startup.reconcile', {
      data: expect.objectContaining({ ok: false, error: 'Error: inspectWorkout failed' }),
    });
    expect(host.textContent).toBe('ready');
  });
});

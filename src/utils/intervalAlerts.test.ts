import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalNotifications } from '@capacitor/local-notifications';
import { cancelIntervalAlerts, scheduleIntervalAlerts } from './restNotifications';

const native = vi.hoisted(() => ({ enabled: true }));
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ show: vi.fn(), clear: vi.fn() }),
  Capacitor: {
    isNativePlatform: () => native.enabled,
    isPluginAvailable: () => true,
    getPlatform: () => 'android',
  },
}));
vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: vi.fn(),
    requestPermissions: vi.fn(),
    checkExactNotificationSetting: vi.fn(),
    changeExactNotificationSetting: vi.fn(),
    createChannel: vi.fn(),
    schedule: vi.fn(),
    cancel: vi.fn(),
    removeDeliveredNotificationsById: vi.fn(),
    addListener: vi.fn(),
  },
}));

const now = Date.parse('2026-12-15T07:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  native.enabled = true;
  vi.mocked(LocalNotifications.checkPermissions).mockResolvedValue({ display: 'granted' });
  vi.mocked(LocalNotifications.checkExactNotificationSetting).mockResolvedValue({
    exact_alarm: 'granted',
  });
  vi.mocked(LocalNotifications.schedule).mockResolvedValue({ notifications: [] });
});

describe('interval transition alerts', () => {
  it('schedules every future transition at once on the rest channel, skipping past ones', async () => {
    const ok = await scheduleIntervalAlerts(
      [
        { at: now - 1000, title: 'Warm-up', body: 'past' },
        { at: now + 300_000, title: 'Fast 1 of 5', body: 'Fast walk' },
        { at: now + 480_000, title: 'Recovery 1 of 5', body: 'Recovery walk' },
      ],
      'https://app/#/workout',
    );
    expect(ok).toBe(true);
    // Earlier interval alarms are replaced, never stacked.
    expect(vi.mocked(LocalNotifications.cancel).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(LocalNotifications.schedule).mock.invocationCallOrder[0]!,
    );
    const { notifications } = vi.mocked(LocalNotifications.schedule).mock.calls[0]![0];
    expect(notifications.map((n) => [n.id, n.title, n.schedule?.at?.getTime()])).toEqual([
      [71100, 'Fast 1 of 5', now + 300_000],
      [71101, 'Recovery 1 of 5', now + 480_000],
    ]);
    expect(notifications[0]).toMatchObject({
      channelId: 'ironpath-rest',
      isExactNotification: true,
      extra: { url: 'https://app/#/workout' },
    });
  });

  it('does not schedule without permission, and never prompts', async () => {
    vi.mocked(LocalNotifications.checkPermissions).mockResolvedValue({ display: 'prompt' });
    const ok = await scheduleIntervalAlerts([{ at: now + 1000, title: 'x', body: 'y' }], 'u');
    expect(ok).toBe(false);
    expect(LocalNotifications.requestPermissions).not.toHaveBeenCalled();
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });

  it('cancels only the interval ids, leaving the rest alert alone', async () => {
    await cancelIntervalAlerts();
    const ids = vi
      .mocked(LocalNotifications.cancel)
      .mock.calls[0]![0].notifications.map((n) => n.id);
    expect(ids[0]).toBe(71100);
    expect(ids).not.toContain(71001);
  });

  it('is a no-op in the browser', async () => {
    native.enabled = false;
    expect(await scheduleIntervalAlerts([{ at: now + 1000, title: 'x', body: 'y' }], 'u')).toBe(
      false,
    );
    expect(LocalNotifications.schedule).not.toHaveBeenCalled();
  });
});

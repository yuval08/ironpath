import { Capacitor } from '@capacitor/core';
import {
  nativeRestNotificationsSupported,
  nativeRestPermission,
  scheduleNativeRestTestAlert,
  cancelNativeRestAlert,
  cancelNativeIntervalAlerts,
  scheduleNativeIntervalAlerts,
} from './nativeRestNotifications';
import type { ScheduledIntervalAlert } from './nativeRestNotifications';

const REST_TAG = 'ironpath-rest-finished';
let generation = 0;

export function notificationsSupported(): boolean {
  return (
    nativeRestNotificationsSupported() ||
    (!Capacitor.isNativePlatform() &&
      typeof Notification !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator)
  );
}

export async function restNotificationPermission(): Promise<NotificationPermission | null> {
  if (nativeRestNotificationsSupported()) return nativeRestPermission();
  return notificationsSupported() ? Notification.permission : null;
}

/** Call directly from a user gesture; permission is never requested by a timer. */
export async function requestRestNotificationPermission(): Promise<NotificationPermission> {
  if (nativeRestNotificationsSupported()) return nativeRestPermission(true);
  if (!notificationsSupported()) return 'denied';
  return Notification.requestPermission();
}

export async function showRestNotification(url: string, body?: string): Promise<boolean> {
  if (nativeRestNotificationsSupported()) return scheduleNativeRestTestAlert(url);
  if (!notificationsSupported() || Notification.permission !== 'granted') return false;
  try {
    const current = generation;
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.active || current !== generation) return false;
    await registration.showNotification('Rest complete', {
      body: body ?? 'Ready for your next set? Tap to return to your workout.',
      tag: REST_TAG,
      icon: new URL(`${import.meta.env.BASE_URL}icons/icon-192.png`, location.href).href,
      data: { url },
    });
    return true;
  } catch {
    return false;
  }
}

export async function closeRestNotifications(): Promise<void> {
  generation += 1;
  if (nativeRestNotificationsSupported()) {
    await cancelNativeRestAlert();
    return;
  }
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const notifications = await registration?.getNotifications({ tag: REST_TAG });
    notifications?.forEach((notification) => notification.close());
  } catch {
    // Permission can be revoked or the worker removed while a workout is open.
  }
}

/* ---- interval walking transitions ---- */

const INTERVAL_TAG = 'ironpath-interval';

/**
 * Schedules every interval transition upfront. Only the native app can deliver
 * while JS is suspended; the browser returns false and relies on in-page alerts.
 */
export function scheduleIntervalAlerts(
  alerts: readonly ScheduledIntervalAlert[],
  url: string,
): Promise<boolean> {
  if (!nativeRestNotificationsSupported()) return Promise.resolve(false);
  return scheduleNativeIntervalAlerts(alerts, url);
}

export async function cancelIntervalAlerts(): Promise<void> {
  if (nativeRestNotificationsSupported()) {
    await cancelNativeIntervalAlerts();
    return;
  }
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const notifications = await registration?.getNotifications({ tag: INTERVAL_TAG });
    notifications?.forEach((notification) => notification.close());
  } catch {
    // Best-effort only.
  }
}

/** Browser only: an immediate transition notification while the page is hidden. */
export async function showIntervalNotification(
  url: string,
  title: string,
  body: string,
): Promise<boolean> {
  if (nativeRestNotificationsSupported()) return false;
  if (!notificationsSupported() || Notification.permission !== 'granted') return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.active) return false;
    await registration.showNotification(title, {
      body,
      tag: INTERVAL_TAG,
      icon: new URL(`${import.meta.env.BASE_URL}icons/icon-192.png`, location.href).href,
      data: { url },
    });
    return true;
  } catch {
    return false;
  }
}

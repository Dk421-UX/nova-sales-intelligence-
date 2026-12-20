/**
 * Browser Web Push & User-Controlled Notification Sound Client Utility.
 * - Standards-based Service Worker registration (`/sw.js`) + PushManager subscription.
 * - Strict respect for browser autoplay policies: audio plays ONLY after user opt-in & gesture.
 */

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputBuffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(outputBuffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function detectDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Windows/i.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS/i.test(ua)
      ? 'macOS'
      : /Android/i.test(ua)
        ? 'Android'
        : /iPhone|iPad/i.test(ua)
          ? 'iOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Desktop';
  return `${browser} on ${os}`;
}

export async function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!isWebPushSupported()) {
    throw new Error('This browser does not support Web Push Notifications (Service Worker + PushManager required).');
  }
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  return reg;
}

export async function getCurrentBrowserPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration('/sw.js');
  if (!reg?.pushManager) return null;
  return reg.pushManager.getSubscription();
}

export async function subscribeCurrentBrowserToPush(vapidPublicKey: string): Promise<{
  endpoint: string;
  p256dh: string;
  authSecret: string;
  deviceLabel: string;
  userAgent: string;
}> {
  if (!isWebPushSupported()) {
    throw new Error('Browser push notifications are not supported in this browser.');
  }
  if (!vapidPublicKey || vapidPublicKey.trim().length < 20) {
    throw new Error('Server VAPID public key is not configured yet. Configure VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY_PEM on the server.');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Browser notifications are blocked in browser site settings. Re-enable notifications for this site to subscribe.'
        : 'Browser notification permission was dismissed.'
    );
  }

  const reg = await registerNotificationServiceWorker();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey.trim()),
    });
  }
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || '';
  const authSecret = json.keys?.auth || '';
  if (!sub.endpoint || !p256dh || !authSecret) {
    throw new Error('Browser returned an incomplete push subscription (missing p256dh or auth key).');
  }

  return {
    endpoint: sub.endpoint,
    p256dh,
    authSecret,
    deviceLabel: detectDeviceLabel(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 240) : '',
  };
}

export async function unsubscribeCurrentBrowserFromPush(): Promise<string | null> {
  const sub = await getCurrentBrowserPushSubscription();
  if (!sub) return null;
  const endpoint = sub.endpoint;
  await sub.unsubscribe();
  return endpoint;
}

/**
 * Plays a gentle two-tone Web Audio API chime ONLY when explicitly enabled by the user.
 * Fails silently if browser autoplay policy requires a prior user gesture.
 */
export function playNotificationChime(): boolean {
  try {
    const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return false;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(587.33, now); // D5
    osc1.frequency.exponentialRampToValueAtTime(880, now + 0.14); // A5
    gain1.gain.setValueAtTime(0.001, now);
    gain1.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.34);

    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.36);
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 450);
    return true;
  } catch {
    return false;
  }
}

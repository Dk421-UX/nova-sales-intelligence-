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
  const rawData = typeof atob === 'function' ? atob(base64) : Buffer.from(base64, 'base64').toString('binary');
  const outputBuffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(outputBuffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function arrayBufferToBase64Url(buf: ArrayBuffer | ArrayBufferView | null | undefined): string {
  if (!buf) return '';
  const bytes =
    buf instanceof ArrayBuffer
      ? new Uint8Array(buf)
      : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Compares a browser PushSubscription's `options.applicationServerKey` against the
 * server's currently configured base64url VAPID public key.
 */
export function doesSubscriptionMatchVapidKey(
  sub: { options?: { applicationServerKey?: ArrayBuffer | ArrayBufferView | null } } | null | undefined,
  expectedVapidPublicKey: string
): boolean {
  if (!sub || !expectedVapidPublicKey || !expectedVapidPublicKey.trim()) return false;
  const currentKey = sub.options?.applicationServerKey;
  if (!currentKey) return false;
  try {
    const currentBytes =
      currentKey instanceof ArrayBuffer
        ? new Uint8Array(currentKey)
        : new Uint8Array(currentKey.buffer, currentKey.byteOffset, currentKey.byteLength);
    const expectedBytes = urlBase64ToUint8Array(expectedVapidPublicKey.trim());
    if (currentBytes.byteLength !== expectedBytes.byteLength || currentBytes.byteLength === 0) {
      return false;
    }
    for (let i = 0; i < currentBytes.byteLength; i++) {
      if (currentBytes[i] !== expectedBytes[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts `{ endpoint, p256dh, authSecret }` from either a live `PushSubscription`
 * or a serialized `VIYAAN_PUSH_SUBSCRIPTION_CHANGED` message payload.
 */
export function extractPushSubscriptionKeys(sub: any): {
  endpoint: string;
  p256dh: string;
  authSecret: string;
} | null {
  if (!sub || typeof sub !== 'object') return null;
  const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint.trim() : '';
  if (!endpoint) return null;

  let p256dh = '';
  let authSecret = '';

  if (typeof sub.toJSON === 'function') {
    try {
      const json = sub.toJSON();
      p256dh = typeof json?.keys?.p256dh === 'string' ? json.keys.p256dh.trim() : '';
      authSecret = typeof json?.keys?.auth === 'string' ? json.keys.auth.trim() : '';
    } catch {}
  }
  if ((!p256dh || !authSecret) && typeof sub.getKey === 'function') {
    try {
      p256dh = p256dh || arrayBufferToBase64Url(sub.getKey('p256dh'));
      authSecret = authSecret || arrayBufferToBase64Url(sub.getKey('auth'));
    } catch {}
  }
  if (!p256dh && typeof sub.keys?.p256dh === 'string') p256dh = sub.keys.p256dh.trim();
  if (!authSecret && typeof sub.keys?.auth === 'string') authSecret = sub.keys.auth.trim();
  if (!p256dh && typeof sub.p256dh === 'string') p256dh = sub.p256dh.trim();
  if (!authSecret && typeof sub.authSecret === 'string') authSecret = sub.authSecret.trim();

  if (!p256dh || !authSecret) return null;
  return { endpoint, p256dh, authSecret };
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

export interface IosPushGuidanceState {
  isIos: boolean;
  isStandalone: boolean;
  requiresHomeScreenInstall: boolean;
}

/**
 * Detects iOS/iPadOS browsers that are NOT running as an installed Home Screen web app.
 * Apple requires iOS/iPadOS web push to be enabled from an installed Home Screen PWA (iOS 16.4+).
 * Returns `requiresHomeScreenInstall: false` on Android, desktop browsers, and installed iOS PWAs.
 */
export function detectIosPushGuidanceState(env?: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  displayModeStandalone?: boolean;
}): IosPushGuidanceState {
  const ua =
    env?.userAgent !== undefined
      ? env.userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  const platform =
    env?.platform !== undefined
      ? env.platform
      : typeof navigator !== 'undefined'
        ? navigator.platform || ''
        : '';
  const maxTouchPoints =
    env?.maxTouchPoints !== undefined
      ? env.maxTouchPoints
      : typeof navigator !== 'undefined'
        ? Number(navigator.maxTouchPoints || 0)
        : 0;

  const isIosUa = /iPhone|iPad|iPod/i.test(ua);
  const isIpadOsDesktopUa = platform === 'MacIntel' && maxTouchPoints > 1;
  const isIos = isIosUa || isIpadOsDesktopUa;

  const navStandalone =
    env?.standalone !== undefined
      ? Boolean(env.standalone)
      : typeof navigator !== 'undefined' && Boolean((navigator as any).standalone === true);
  const mediaStandalone =
    env?.displayModeStandalone !== undefined
      ? Boolean(env.displayModeStandalone)
      : typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(display-mode: standalone)').matches;

  const isStandalone = navStandalone || mediaStandalone;
  return {
    isIos,
    isStandalone,
    requiresHomeScreenInstall: isIos && !isStandalone,
  };
}

export type WebPushSetupStatus =
  | 'PERMISSION_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'SERVICE_WORKER_READY'
  | 'SUBSCRIPTION_REQUIRED'
  | 'SUBSCRIPTION_ACTIVE';

export type WebPushDeliveryStatus =
  | 'DELIVERY_PENDING'
  | 'DELIVERY_ACCEPTED'
  | 'DELIVERY_FAILED'
  | 'NONE';

export interface CustomerPushServerDiagnostics {
  vapidConfigured: boolean;
  vapidReady: boolean;
  vapidDiagnostic: string | null;
  fcmConfigured?: boolean;
  fcmReady?: boolean;
  fcmDiagnostic?: string | null;
  activeDeviceCount: number;
  activeFcmDeviceCount?: number;
  invalidFcmDeviceCount?: number;
  invalidDeviceCount: number;
  optedOutDeviceCount: number;
  totalEligibleDevices?: number;
  successfulProviderAcceptances?: number;
  failedDevices?: number;
  pendingRetries?: number;
  expiredSubscriptions?: number;
  fallbackAttempts?: { total: number; pending: number; accepted: number; failed: number };
  terminalFailures?: number;
  partialFailure?: boolean;
  lastSubscriptionError: string | null;
  deliveryStatus: WebPushDeliveryStatus;
  deliveryCounts: { pending: number; accepted: number; failed: number };
  displayVerifiedByOs: false;
  lastAttemptAt: string | null;
  lastAcceptedAt: string | null;
  lastDeliveryErrorCode: string | null;
  lastDeliveryError: string | null;
  devices?: Array<{
    subscriptionId: string | null;
    provider?: 'VAPID' | 'FCM';
    deviceLabel: string;
    subscriptionStatus: 'ACTIVE' | 'INVALID' | 'OPTED_OUT' | 'UNKNOWN';
    deliveryStatus: WebPushDeliveryStatus;
    attemptCount: number;
    lastAttemptAt: string | null;
    lastAcceptedAt: string | null;
    lastErrorCode: string | null;
    lastError: string | null;
    swReceived: boolean;
    displayRequested: boolean;
    clicked: boolean;
  }>;
  latestNotificationLifecycle?: {
    notificationId: string;
    notificationCreated: boolean;
    outboxQueued: boolean;
    deliveryAttempted: boolean;
    pushProviderAccepted: boolean;
    browserReceiptConfirmed: boolean;
    notificationClicked: boolean;
    notificationRead: boolean;
    displayVerifiedByOs: false;
  } | null;
  activeTransport?: 'FCM' | 'VAPID' | 'BOTH' | 'NONE';
  honestDeliveryStage?:
    | 'DEVICE_NOT_REGISTERED'
    | 'TOKEN_ACTIVE'
    | 'QUEUED'
    | 'PROCESSING'
    | 'PROVIDER_ACCEPTED'
    | 'DELIVERY_UNCONFIRMED'
    | 'DISPLAY_REQUESTED'
    | 'CLICKED'
    | 'FAILED'
    | 'SUPPRESSED';
  worker?: {
    workerStatus: 'WORKER_RUNNING' | 'WORKER_DEGRADED' | 'WORKER_NOT_RUNNING';
    activeWorkers: number;
    staleWorkers: number;
    inProcessRunning: boolean;
    lastHeartbeatAt: string | null;
    queueDepth: { pending: number; processing: number; retryWait: number; failedDeadLetter: number };
    diagnosticMessage: string | null;
  };
  telemetry: {
    swReceivedCount: number;
    displayRequestSucceededCount: number;
    clickedCount: number;
  };
}

export interface DerivedWebPushDiagnostics {
  setupStatus: WebPushSetupStatus;
  serviceWorkerStatus: 'SERVICE_WORKER_READY' | 'SERVICE_WORKER_NOT_READY';
  deliveryStatus: WebPushDeliveryStatus;
  activeCodes: string[];
  summary: string;
  deliveryNote: string | null;
  errorMessage: string | null;
  canEnableOnThisDevice: boolean;
}

/**
 * Pure, deterministic Phase C diagnostic status resolver.
 * Explicitly surfaces:
 *   PERMISSION_REQUIRED | PERMISSION_DENIED | SERVICE_WORKER_READY |
 *   SUBSCRIPTION_REQUIRED | SUBSCRIPTION_ACTIVE |
 *   DELIVERY_PENDING | DELIVERY_ACCEPTED | DELIVERY_FAILED
 * Never treats DELIVERY_ACCEPTED as proof that an OS banner or sound appeared on the device.
 */
export function deriveWebPushDiagnosticState(input: {
  browserSupported: boolean;
  permission: NotificationPermission | 'unsupported';
  serviceWorkerActive: boolean;
  thisDeviceSubscribed: boolean;
  webPushEnabled: boolean;
  optedOutAll: boolean;
  syncFailed: boolean;
  vapidReady: boolean;
  serverDiagnostics?: CustomerPushServerDiagnostics | null;
}): DerivedWebPushDiagnostics {
  const swStatus: 'SERVICE_WORKER_READY' | 'SERVICE_WORKER_NOT_READY' = input.serviceWorkerActive
    ? 'SERVICE_WORKER_READY'
    : 'SERVICE_WORKER_NOT_READY';
  const srv = input.serverDiagnostics || null;
  const deliveryStatus: WebPushDeliveryStatus = srv?.deliveryStatus || 'NONE';

  let setupStatus: WebPushSetupStatus;
  let summary: string;

  if (!input.browserSupported || input.permission === 'unsupported') {
    setupStatus = 'PERMISSION_REQUIRED';
    summary = 'Browser notifications are not supported in this browser.';
  } else if (input.permission === 'denied') {
    setupStatus = 'PERMISSION_DENIED';
    summary = 'Notifications are blocked in your browser settings. Allow notifications for this site to receive alerts.';
  } else if (input.permission !== 'granted') {
    setupStatus = 'PERMISSION_REQUIRED';
    summary = 'Grant browser notification permission to receive alerts on this device even when the tab is closed.';
  } else if (input.thisDeviceSubscribed && input.webPushEnabled && !input.optedOutAll && !input.syncFailed) {
    setupStatus = 'SUBSCRIPTION_ACTIVE';
    summary = 'This device has an active push subscription using your browser/OS default notification sound.';
  } else if (input.serviceWorkerActive && !input.thisDeviceSubscribed) {
    setupStatus = 'SUBSCRIPTION_REQUIRED';
    summary =
      srv && srv.invalidDeviceCount > 0 && srv.activeDeviceCount === 0
        ? 'Your previous push registration expired. Click Enable Notifications to renew this device.'
        : 'Permission is granted and the service worker is ready, but this device still needs an active push subscription.';
  } else if (input.serviceWorkerActive) {
    setupStatus = 'SERVICE_WORKER_READY';
    summary = 'Service worker is active; synchronizing your push subscription with the server.';
  } else {
    setupStatus = 'SUBSCRIPTION_REQUIRED';
    summary = 'Click Enable Notifications to register the service worker and subscribe this device.';
  }

  let deliveryNote: string | null = null;
  if (deliveryStatus === 'DELIVERY_PENDING') {
    deliveryNote = 'Latest push alert is queued and awaiting background worker dispatch.';
  } else if (deliveryStatus === 'DELIVERY_ACCEPTED') {
    const swShown = srv?.telemetry?.displayRequestSucceededCount || 0;
    deliveryNote =
      swShown > 0
        ? `Accepted by browser push service (service worker requested display ${swShown} time(s); OS banner & sound still depend on device notification and Do Not Disturb settings).`
        : 'Accepted by browser push service (not proof of OS banner display — visibility and sound depend on device settings and Do Not Disturb).';
  } else if (deliveryStatus === 'DELIVERY_FAILED') {
    deliveryNote = srv?.lastDeliveryError
      ? `Last push delivery failed: ${srv.lastDeliveryError}`
      : 'Last push delivery failed. Re-enabling notifications on this device may resolve expired registrations.';
  }

  let errorMessage: string | null = null;
  if (!input.vapidReady && srv?.vapidDiagnostic) {
    errorMessage = srv.vapidDiagnostic;
  } else if (deliveryStatus === 'DELIVERY_FAILED' && srv?.lastDeliveryError) {
    errorMessage = srv.lastDeliveryError;
  } else if (srv?.invalidDeviceCount && srv.invalidDeviceCount > 0 && !input.thisDeviceSubscribed) {
    errorMessage = 'A previous browser push subscription expired (HTTP 404/410) and was cleaned up. Click Enable Notifications to re-register.';
  }

  const activeCodes: string[] = [setupStatus];
  if (swStatus === 'SERVICE_WORKER_READY' && setupStatus !== 'SERVICE_WORKER_READY') {
    activeCodes.push('SERVICE_WORKER_READY');
  }
  if (deliveryStatus !== 'NONE') {
    activeCodes.push(deliveryStatus);
  }

  return {
    setupStatus,
    serviceWorkerStatus: swStatus,
    deliveryStatus,
    activeCodes,
    summary,
    deliveryNote,
    errorMessage,
    canEnableOnThisDevice:
      input.browserSupported &&
      input.permission !== 'denied' &&
      input.permission !== 'unsupported' &&
      input.vapidReady &&
      setupStatus !== 'SUBSCRIPTION_ACTIVE',
  };
}

export const SMART_PUSH_INVITE_TITLE = 'Never miss an important update 🔔';
export const SMART_PUSH_INVITE_DESCRIPTION =
  'Receive important updates about appointments, bookings, offers and messages directly on your device.';

export type SmartNotificationPromptMode =
  | 'INVITATION'
  | 'ACTIVE_SUBTLE'
  | 'SUBSCRIPTION_REPAIR'
  | 'DENIED_RECOVERY'
  | 'IOS_INSTALL_GUIDE'
  | 'HIDDEN_DISMISSED';

/**
 * Canonical 7-state persistent browser notification permission & subscription lifecycle.
 * Strictly separates browser permission (`PERMISSION_GRANTED`) from an active verified push
 * subscription (`SUBSCRIPTION_ACTIVE`), expired registrations (`SUBSCRIPTION_EXPIRED`),
 * and missing/unsynced subscriptions (`SUBSCRIPTION_REPAIR_REQUIRED`).
 */
export type PersistentNotificationLifecycleState =
  | 'UNSUPPORTED'
  | 'DEFAULT'
  | 'PERMISSION_GRANTED'
  | 'PERMISSION_DENIED'
  | 'SUBSCRIPTION_ACTIVE'
  | 'SUBSCRIPTION_EXPIRED'
  | 'SUBSCRIPTION_REPAIR_REQUIRED';

export interface PersistentNotificationUiState {
  inviteDismissed: boolean;
  lastActivatedAt: string | null;
  lastState: PersistentNotificationLifecycleState | null;
}

export function resolvePersistentNotificationState(input: {
  browserSupported: boolean;
  permission: NotificationPermission | 'unsupported';
  thisDeviceSubscribed: boolean;
  optedOutAll: boolean;
  syncFailed?: boolean;
  isReconciling?: boolean;
  reconciliationCompleted?: boolean;
  serverDiagnostics?: CustomerPushServerDiagnostics | null;
}): PersistentNotificationLifecycleState {
  if (!input.browserSupported || input.permission === 'unsupported') {
    return 'UNSUPPORTED';
  }
  if (input.permission === 'denied') {
    return 'PERMISSION_DENIED';
  }
  if (input.permission !== 'granted') {
    return 'DEFAULT';
  }
  if (input.thisDeviceSubscribed && !input.syncFailed && !input.optedOutAll) {
    return 'SUBSCRIPTION_ACTIVE';
  }
  if (input.optedOutAll) {
    return 'PERMISSION_GRANTED';
  }
  if (input.isReconciling || input.reconciliationCompleted === false) {
    return 'PERMISSION_GRANTED';
  }
  const expiredCount =
    Number(input.serverDiagnostics?.invalidDeviceCount || 0) +
    Number(input.serverDiagnostics?.invalidFcmDeviceCount || 0);
  if (expiredCount > 0 && !input.thisDeviceSubscribed) {
    return 'SUBSCRIPTION_EXPIRED';
  }
  return 'SUBSCRIPTION_REPAIR_REQUIRED';
}

export interface BrowserPermissionRecoveryInfo {
  browserName: string;
  headline: string;
  steps: string[];
}

/**
 * Returns browser-specific, non-intrusive recovery instructions when Notification.permission === 'denied'.
 * Tailored for Android Chrome, Windows Chrome, and Microsoft Edge without ever re-prompting native permission.
 */
export function getBrowserPermissionRecoveryInstructions(userAgent?: string): BrowserPermissionRecoveryInfo {
  const ua =
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  const isAndroid = /Android/i.test(ua);
  const isEdge = /Edg\//i.test(ua);
  const isChrome = /Chrome\//i.test(ua) && !isEdge;

  if (isAndroid && isChrome) {
    return {
      browserName: 'Android Chrome',
      headline: 'Notifications are blocked in Android Chrome',
      steps: [
        'Tap the site settings (tune/lock) icon next to the website address bar.',
        'Tap Permissions → Notifications and switch to Allow.',
        'Return to this page and tap Check Permission (or reload) to activate alerts.',
      ],
    };
  }
  if (isEdge) {
    return {
      browserName: 'Microsoft Edge',
      headline: 'Notifications are blocked in Microsoft Edge',
      steps: [
        'Click the lock icon on the left side of the address bar.',
        'Open Permissions for this site → Notifications and select Allow.',
        'Return here and click Check Permission (or reload) to complete setup.',
      ],
    };
  }
  if (isChrome) {
    return {
      browserName: 'Chrome',
      headline: 'Notifications are blocked in Chrome',
      steps: [
        'Click the tune / site settings icon to the left of the address bar.',
        'Find Notifications and toggle it to Allow (or click Site settings → Notifications → Allow).',
        'Return here and click Check Permission (or reload) to complete setup.',
      ],
    };
  }
  return {
    browserName: 'your browser',
    headline: 'Notifications are blocked in your browser settings',
    steps: [
      'Open site permissions for this website from your browser address bar or settings.',
      'Change Notifications from Block to Allow.',
      'Return here and click Check Permission (or reload) to turn notifications on.',
    ],
  };
}

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function resolveDefaultPersistentStorage(): SessionStorageLike | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {}
  try {
    if (typeof sessionStorage !== 'undefined') return sessionStorage;
  } catch {}
  return null;
}

export function getPersistentNotificationUiKey(token: string): string {
  const suffix = String(token || '').trim().slice(-16) || 'default';
  return `viyaan_push_ui_state_v1_${suffix}`;
}

export function readPersistentNotificationUiState(
  token: string,
  storage?: SessionStorageLike | null
): PersistentNotificationUiState {
  const store = storage !== undefined ? storage : resolveDefaultPersistentStorage();
  if (!store) return { inviteDismissed: false, lastActivatedAt: null, lastState: null };
  try {
    const raw = store.getItem(getPersistentNotificationUiKey(token));
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        inviteDismissed: Boolean(parsed?.inviteDismissed),
        lastActivatedAt: typeof parsed?.lastActivatedAt === 'string' ? parsed.lastActivatedAt : null,
        lastState: typeof parsed?.lastState === 'string' ? (parsed.lastState as PersistentNotificationLifecycleState) : null,
      };
    }
    const legacy = store.getItem(getPushInviteDismissalKey(token));
    if (legacy === '1') {
      return { inviteDismissed: true, lastActivatedAt: null, lastState: null };
    }
  } catch {}
  return { inviteDismissed: false, lastActivatedAt: null, lastState: null };
}

export function writePersistentNotificationUiState(
  token: string,
  patch: Partial<PersistentNotificationUiState>,
  storage?: SessionStorageLike | null
): PersistentNotificationUiState {
  const store = storage !== undefined ? storage : resolveDefaultPersistentStorage();
  const prev = readPersistentNotificationUiState(token, store);
  const next: PersistentNotificationUiState = {
    inviteDismissed: patch.inviteDismissed !== undefined ? Boolean(patch.inviteDismissed) : prev.inviteDismissed,
    lastActivatedAt: patch.lastActivatedAt !== undefined ? patch.lastActivatedAt : prev.lastActivatedAt,
    lastState: patch.lastState !== undefined ? patch.lastState : prev.lastState,
  };
  if (store) {
    try {
      store.setItem(getPersistentNotificationUiKey(token), JSON.stringify(next));
      if (next.inviteDismissed) store.setItem(getPushInviteDismissalKey(token), '1');
      else store.removeItem(getPushInviteDismissalKey(token));
    } catch {}
  }
  return next;
}

/**
 * Persists non-sensitive dismissal state across visits using localStorage (with sessionStorage fallback)
 * while still honoring any injected storage object in unit tests.
 * Scoped by an opaque suffix so raw customer tokens are never stored.
 */
export function getPushInviteDismissalKey(token: string): string {
  const suffix = String(token || '').trim().slice(-16) || 'default';
  return `viyaan_push_invite_dismissed_${suffix}`;
}

export function isPushInviteDismissedForSession(
  token: string,
  storage?: SessionStorageLike | null
): boolean {
  const store = storage !== undefined ? storage : resolveDefaultPersistentStorage();
  if (!store) return false;
  try {
    if (store.getItem(getPushInviteDismissalKey(token)) === '1') return true;
    const rawState = store.getItem(getPersistentNotificationUiKey(token));
    if (rawState) {
      const parsed = JSON.parse(rawState);
      return Boolean(parsed?.inviteDismissed);
    }
    return false;
  } catch {
    return false;
  }
}

export function setPushInviteDismissedForSession(
  token: string,
  dismissed: boolean,
  storage?: SessionStorageLike | null
): void {
  const store = storage !== undefined ? storage : resolveDefaultPersistentStorage();
  if (!store) return;
  try {
    const key = getPushInviteDismissalKey(token);
    if (dismissed) store.setItem(key, '1');
    else store.removeItem(key);
    if (storage === undefined) {
      const prev = readPersistentNotificationUiState(token, store);
      store.setItem(
        getPersistentNotificationUiKey(token),
        JSON.stringify({ ...prev, inviteDismissed: dismissed })
      );
    }
  } catch {}
}

export interface SmartNotificationPromptView {
  mode: SmartNotificationPromptMode;
  persistentState: PersistentNotificationLifecycleState;
  title: string;
  description: string;
  multiDeviceHint: string | null;
  showEnableButton: boolean;
  showMaybeLaterButton: boolean;
  canEnableInSettings: boolean;
  recovery: BrowserPermissionRecoveryInfo | null;
}

/**
 * Pure Stage 2 + Phase C UX presentation resolver built directly on the 7-state lifecycle.
 * Guarantees:
 * - Server-side `activeDeviceCount > 0` NEVER makes an unsubscribed browser appear active.
 * - When `permission === 'granted'`, the initial `INVITATION` prompt is NEVER shown again:
 *   reconciling stays silent (`HIDDEN_DISMISSED`), active shows `ACTIVE_SUBTLE`, and
 *   expired/unsynced subscriptions surface a separate calm `SUBSCRIPTION_REPAIR` action.
 * - "Maybe Later" persists across visits via localStorage while keeping Settings enablement available.
 * - Denied permission shows browser-specific recovery instructions and never re-triggers native prompts.
 */
export function resolveSmartNotificationPromptView(input: {
  diagnostics: DerivedWebPushDiagnostics;
  browserSupported: boolean;
  permission: NotificationPermission | 'unsupported';
  vapidReady: boolean;
  requiresHomeScreenInstall: boolean;
  dismissedForSession: boolean;
  thisDeviceSubscribed: boolean;
  activeDeviceCount: number;
  optedOutAll?: boolean;
  syncFailed?: boolean;
  isReconciling?: boolean;
  reconciliationCompleted?: boolean;
  serverDiagnostics?: CustomerPushServerDiagnostics | null;
  userAgent?: string;
}): SmartNotificationPromptView {
  const persistentState = resolvePersistentNotificationState({
    browserSupported: input.browserSupported,
    permission: input.permission,
    thisDeviceSubscribed: input.thisDeviceSubscribed,
    optedOutAll: Boolean(input.optedOutAll),
    syncFailed: Boolean(input.syncFailed),
    isReconciling: Boolean(input.isReconciling),
    reconciliationCompleted: input.reconciliationCompleted,
    serverDiagnostics: input.serverDiagnostics,
  });

  const canEnableInSettings =
    input.browserSupported &&
    input.vapidReady &&
    !input.requiresHomeScreenInstall &&
    input.permission !== 'denied' &&
    input.permission !== 'unsupported' &&
    input.diagnostics.setupStatus !== 'SUBSCRIPTION_ACTIVE';

  if (input.diagnostics.setupStatus === 'SUBSCRIPTION_ACTIVE' && input.thisDeviceSubscribed) {
    return {
      mode: 'ACTIVE_SUBTLE',
      persistentState: 'SUBSCRIPTION_ACTIVE',
      title: 'Notifications Active',
      description: 'Important updates will reach this device using your default notification sound.',
      multiDeviceHint: null,
      showEnableButton: false,
      showMaybeLaterButton: false,
      canEnableInSettings: false,
      recovery: null,
    };
  }

  if (input.permission === 'denied') {
    const recovery = getBrowserPermissionRecoveryInstructions(input.userAgent);
    return {
      mode: input.dismissedForSession ? 'HIDDEN_DISMISSED' : 'DENIED_RECOVERY',
      persistentState: 'PERMISSION_DENIED',
      title: recovery.headline,
      description: 'We will not prompt you again automatically. Follow the steps below to allow notifications whenever you are ready.',
      multiDeviceHint: null,
      showEnableButton: false,
      showMaybeLaterButton: !input.dismissedForSession,
      canEnableInSettings: false,
      recovery,
    };
  }

  if (input.requiresHomeScreenInstall) {
    return {
      mode: input.dismissedForSession ? 'HIDDEN_DISMISSED' : 'IOS_INSTALL_GUIDE',
      persistentState,
      title: SMART_PUSH_INVITE_TITLE,
      description: 'Add your personal space to your iPhone/iPad Home Screen to enable device notifications.',
      multiDeviceHint: null,
      showEnableButton: false,
      showMaybeLaterButton: !input.dismissedForSession,
      canEnableInSettings: false,
      recovery: null,
    };
  }

  if (!input.browserSupported || !input.vapidReady) {
    return {
      mode: 'HIDDEN_DISMISSED',
      persistentState: !input.browserSupported ? 'UNSUPPORTED' : persistentState,
      title: SMART_PUSH_INVITE_TITLE,
      description: SMART_PUSH_INVITE_DESCRIPTION,
      multiDeviceHint: null,
      showEnableButton: false,
      showMaybeLaterButton: false,
      canEnableInSettings: false,
      recovery: null,
    };
  }

  // Never show the initial activation invitation once browser permission is already granted.
  if (input.permission === 'granted') {
    if (input.isReconciling || input.reconciliationCompleted === false || input.optedOutAll) {
      return {
        mode: 'HIDDEN_DISMISSED',
        persistentState: 'PERMISSION_GRANTED',
        title: 'Notifications Allowed',
        description: 'Checking your device notification connection…',
        multiDeviceHint: null,
        showEnableButton: false,
        showMaybeLaterButton: false,
        canEnableInSettings,
        recovery: null,
      };
    }
    if (persistentState === 'SUBSCRIPTION_EXPIRED' || persistentState === 'SUBSCRIPTION_REPAIR_REQUIRED') {
      return {
        mode: input.dismissedForSession ? 'HIDDEN_DISMISSED' : 'SUBSCRIPTION_REPAIR',
        persistentState,
        title:
          persistentState === 'SUBSCRIPTION_EXPIRED'
            ? 'Reconnect notifications on this device'
            : 'Finish connecting this device',
        description:
          persistentState === 'SUBSCRIPTION_EXPIRED'
            ? 'Your previous alert registration expired. Reconnect in one tap — you will not be asked for browser permission again.'
            : 'Browser permission is already allowed. Tap below to repair your device alert connection without reloading.',
        multiDeviceHint: null,
        showEnableButton: true,
        showMaybeLaterButton: !input.dismissedForSession,
        canEnableInSettings,
        recovery: null,
      };
    }
  }

  if (input.dismissedForSession) {
    return {
      mode: 'HIDDEN_DISMISSED',
      persistentState,
      title: SMART_PUSH_INVITE_TITLE,
      description: SMART_PUSH_INVITE_DESCRIPTION,
      multiDeviceHint: null,
      showEnableButton: false,
      showMaybeLaterButton: false,
      canEnableInSettings,
      recovery: null,
    };
  }

  const multiDeviceHint =
    input.activeDeviceCount > 0 && !input.thisDeviceSubscribed
      ? `Active on ${input.activeDeviceCount} other device${input.activeDeviceCount === 1 ? '' : 's'} — enable here to receive notifications on this browser too.`
      : null;

  return {
    mode: 'INVITATION',
    persistentState,
    title: SMART_PUSH_INVITE_TITLE,
    description: SMART_PUSH_INVITE_DESCRIPTION,
    multiDeviceHint,
    showEnableButton: true,
    showMaybeLaterButton: true,
    canEnableInSettings,
    recovery: null,
  };
}

export async function getServiceWorkerReadyStatus(): Promise<{
  registered: boolean;
  active: boolean;
  scope: string | null;
}> {
  if (!isWebPushSupported()) {
    return { registered: false, active: false, scope: null };
  }
  try {
    const reg =
      (await navigator.serviceWorker.getRegistration('/')) ||
      (await navigator.serviceWorker.getRegistration('/sw.js'));
    if (!reg) {
      return { registered: false, active: false, scope: null };
    }
    return {
      registered: true,
      active: Boolean(reg.active && reg.active.state === 'activated'),
      scope: reg.scope || null,
    };
  } catch {
    return { registered: false, active: false, scope: null };
  }
}

export async function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration> {
  if (!isWebPushSupported()) {
    throw new Error('This browser does not support Web Push Notifications (Service Worker + PushManager required).');
  }
  // Reuse an already-activated root service worker directly to avoid unnecessary SW update churn on every visit.
  const existing =
    (await navigator.serviceWorker.getRegistration('/')) ||
    (await navigator.serviceWorker.getRegistration('/sw.js'));
  if (existing && existing.active && existing.active.state === 'activated' && existing.scope.endsWith('/')) {
    return existing;
  }
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  const readyReg = await navigator.serviceWorker.ready;
  return readyReg || reg;
}

export async function getCurrentBrowserPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  const reg =
    (await navigator.serviceWorker.getRegistration('/')) ||
    (await navigator.serviceWorker.getRegistration('/sw.js'));
  if (!reg?.pushManager) return null;
  return reg.pushManager.getSubscription();
}

export interface PushSubscriptionLifecycleDeps {
  isSupported?: () => boolean;
  requestPermission?: () => Promise<NotificationPermission>;
  getRegistration?: () => Promise<{
    pushManager: {
      getSubscription: () => Promise<any>;
      subscribe: (opts: { userVisibleOnly: boolean; applicationServerKey: Uint8Array<ArrayBuffer> }) => Promise<any>;
    };
  }>;
  detectLabel?: () => string;
  getUserAgent?: () => string;
}

export interface EnsurePushSubscriptionResult {
  endpoint: string;
  p256dh: string;
  authSecret: string;
  deviceLabel: string;
  userAgent: string;
  replacedStaleSubscription: boolean;
  reusedExisting: boolean;
  previousEndpoint: string | null;
}

/**
 * Ensures the browser has an active PushSubscription matching the currently configured VAPID public key.
 * - Detects stale/mismatched `applicationServerKey` subscriptions, safely unsubscribes them, and re-subscribes.
 * - Avoids duplicate subscriptions by reusing a valid matching subscription.
 */
export async function ensureBrowserPushSubscription(
  vapidPublicKey: string,
  deps: PushSubscriptionLifecycleDeps = {}
): Promise<EnsurePushSubscriptionResult> {
  const supported = deps.isSupported ? deps.isSupported() : isWebPushSupported();
  if (!supported) {
    throw new Error('This browser or device does not support push notifications.');
  }
  const cleanKey = String(vapidPublicKey || '').trim();
  if (!cleanKey || cleanKey.length < 80) {
    throw new Error('Browser push notifications are not configured on the server yet.');
  }

  let appServerKeyBytes: Uint8Array<ArrayBuffer>;
  try {
    appServerKeyBytes = urlBase64ToUint8Array(cleanKey);
    if (appServerKeyBytes.byteLength !== 65 || appServerKeyBytes[0] !== 0x04) {
      throw new Error('Invalid VAPID public key length');
    }
  } catch {
    throw new Error('Server push notification key is invalid. Please contact support.');
  }

  const permission = deps.requestPermission
    ? await deps.requestPermission()
    : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Notifications are blocked in your browser settings. Allow notifications for this site to turn them on.'
        : 'Notification permission was not granted.'
    );
  }

  const reg = deps.getRegistration ? await deps.getRegistration() : await registerNotificationServiceWorker();
  if (!reg?.pushManager) {
    throw new Error('This browser does not support background push subscriptions.');
  }

  let sub = await reg.pushManager.getSubscription();
  let replacedStaleSubscription = false;
  let reusedExisting = false;
  let previousEndpoint: string | null = null;

  if (sub) {
    const existingKeys = extractPushSubscriptionKeys(sub);
    const keyMatches = doesSubscriptionMatchVapidKey(sub, cleanKey);
    if (keyMatches && existingKeys) {
      reusedExisting = true;
    } else {
      // Capture old endpoint BEFORE replacing so the caller can clean up the stale backend row
      // AFTER the replacement subscription is safely persisted.
      previousEndpoint = typeof sub.endpoint === 'string' && sub.endpoint.trim() ? sub.endpoint.trim() : null;
      try {
        if (typeof sub.unsubscribe === 'function') {
          await sub.unsubscribe();
        }
      } catch {
        // Proceed with fresh subscribe even if old unsubscribe fails
      }
      sub = null;
      replacedStaleSubscription = true;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKeyBytes,
    });
  }

  const extracted = extractPushSubscriptionKeys(sub);
  if (!extracted) {
    throw new Error('Browser returned an incomplete push subscription (missing encryption keys).');
  }

  return {
    endpoint: extracted.endpoint,
    p256dh: extracted.p256dh,
    authSecret: extracted.authSecret,
    deviceLabel: deps.detectLabel ? deps.detectLabel() : detectDeviceLabel(),
    userAgent: deps.getUserAgent
      ? deps.getUserAgent()
      : typeof navigator !== 'undefined'
        ? navigator.userAgent.slice(0, 240)
        : '',
    replacedStaleSubscription,
    reusedExisting,
    previousEndpoint: previousEndpoint && previousEndpoint !== extracted.endpoint ? previousEndpoint : null,
  };
}

/**
 * Shared FIFO concurrency coordinator for all browser push subscription mutations
 * (background reconciliation, manual enable/disable, and SW rotation messages).
 * - Guarantees only one subscription mutation/persist/cleanup executes at a time.
 * - Releases the lock in `finally` so errors never deadlock or block future retries.
 * - Tracks monotonic operation epochs so stale async completions never overwrite newer UI state.
 */
export function createPushOperationCoordinator() {
  let tail: Promise<void> = Promise.resolve();
  let activeCount = 0;
  let opEpoch = 0;

  return {
    isBusy: () => activeCount > 0,
    getEpoch: () => opEpoch,
    async run<T>(
      task: (epoch: number) => Promise<T>
    ): Promise<{ result: T; epoch: number; isLatest: () => boolean }> {
      const myEpoch = ++opEpoch;
      const prev = tail;
      let release!: () => void;
      tail = new Promise<void>(resolve => {
        release = resolve;
      });
      activeCount++;
      try {
        await prev.catch(() => {});
        const result = await task(myEpoch);
        return {
          result,
          epoch: myEpoch,
          isLatest: () => myEpoch === opEpoch,
        };
      } finally {
        activeCount = Math.max(0, activeCount - 1);
        release();
      }
    },
  };
}

/**
 * Reconciles the browser's current PushSubscription authoritatively with the backend.
 * - Performs one idempotent synchronization per page load (`sessionSyncedEndpoint`) whenever
 *   permission is granted and a valid browser subscription exists.
 * - NEVER uses `activeDeviceCount > 0` or a `localStorage` marker to skip required backend sync
 *   (fixes multi-device gap where another device is active while this device is missing on backend).
 * - Replaces mismatched VAPID-key subscriptions using safe ordering (persist NEW first, cleanup OLD after).
 * - Failed synchronization never marks `sessionSyncedEndpoint`, keeping retries clean.
 */
export async function reconcileBrowserPushSubscription(opts: {
  vapidPublicKey: string;
  permission?: NotificationPermission | 'unsupported';
  optedOutAll?: boolean;
  /** Endpoint already confirmed persisted to the backend during THIS page load/session. */
  sessionSyncedEndpoint?: string | null;
  /** Optional previously known endpoint (e.g., from prior session) used ONLY for best-effort cleanup after rotation, NEVER to skip sync. */
  previousKnownEndpoint?: string | null;
  getExistingSubscription?: () => Promise<any>;
  ensureSubscription?: (vapidPublicKey: string) => Promise<EnsurePushSubscriptionResult>;
  persistSubscription: (payload: {
    endpoint: string;
    p256dh: string;
    authSecret: string;
    deviceLabel?: string;
  }) => Promise<unknown>;
  cleanupPreviousEndpoint?: (oldEndpoint: string) => Promise<unknown>;
  detectLabel?: () => string;
}): Promise<{
  action: 'NO_SUBSCRIPTION' | 'ALREADY_SYNCED' | 'SYNCED_EXISTING' | 'REPLACED_STALE' | 'SKIPPED';
  endpoint: string | null;
  cleanedPreviousEndpoint: boolean;
  cleanupError?: string;
}> {
  const cleanKey = String(opts.vapidPublicKey || '').trim();
  const perm = opts.permission ?? getBrowserNotificationPermission();
  if (opts.optedOutAll || perm !== 'granted' || cleanKey.length < 80) {
    return { action: 'SKIPPED', endpoint: null, cleanedPreviousEndpoint: false };
  }

  const existing = opts.getExistingSubscription
    ? await opts.getExistingSubscription()
    : await getCurrentBrowserPushSubscription();
  if (!existing) {
    return { action: 'NO_SUBSCRIPTION', endpoint: null, cleanedPreviousEndpoint: false };
  }

  const existingKeys = extractPushSubscriptionKeys(existing);
  const keyMatches = doesSubscriptionMatchVapidKey(existing, cleanKey);

  // Case 1: VAPID key mismatch or incomplete keys -> replace locally, persist NEW first, then best-effort cleanup OLD
  if (!keyMatches || !existingKeys) {
    const refreshed = opts.ensureSubscription
      ? await opts.ensureSubscription(cleanKey)
      : await ensureBrowserPushSubscription(cleanKey, { requestPermission: async () => 'granted' });
    await opts.persistSubscription({
      endpoint: refreshed.endpoint,
      p256dh: refreshed.p256dh,
      authSecret: refreshed.authSecret,
      deviceLabel: refreshed.deviceLabel,
    });
    const oldEp =
      refreshed.previousEndpoint ||
      (opts.previousKnownEndpoint && opts.previousKnownEndpoint !== refreshed.endpoint
        ? opts.previousKnownEndpoint
        : null);
    let cleanedPreviousEndpoint = false;
    let cleanupError: string | undefined;
    if (oldEp && oldEp !== refreshed.endpoint && opts.cleanupPreviousEndpoint) {
      try {
        await opts.cleanupPreviousEndpoint(oldEp);
        cleanedPreviousEndpoint = true;
      } catch (err: any) {
        cleanupError = String(err?.message || 'Old subscription cleanup failed.');
      }
    }
    return {
      action: 'REPLACED_STALE',
      endpoint: refreshed.endpoint,
      cleanedPreviousEndpoint,
      ...(cleanupError ? { cleanupError } : {}),
    };
  }

  // Case 2: Matching VAPID key — skip ONLY if THIS exact endpoint was already confirmed persisted
  // during THIS page load/session. Never trust activeDeviceCount > 0 or localStorage alone.
  if (opts.sessionSyncedEndpoint && opts.sessionSyncedEndpoint === existingKeys.endpoint) {
    return { action: 'ALREADY_SYNCED', endpoint: existingKeys.endpoint, cleanedPreviousEndpoint: false };
  }

  await opts.persistSubscription({
    endpoint: existingKeys.endpoint,
    p256dh: existingKeys.p256dh,
    authSecret: existingKeys.authSecret,
    deviceLabel: opts.detectLabel ? opts.detectLabel() : detectDeviceLabel(),
  });

  // If this device previously synced a different endpoint (closed-tab rotation), best-effort remove the old endpoint
  let cleanedPreviousEndpoint = false;
  let cleanupError: string | undefined;
  if (
    opts.previousKnownEndpoint &&
    opts.previousKnownEndpoint !== existingKeys.endpoint &&
    opts.cleanupPreviousEndpoint
  ) {
    try {
      await opts.cleanupPreviousEndpoint(opts.previousKnownEndpoint);
      cleanedPreviousEndpoint = true;
    } catch (err: any) {
      cleanupError = String(err?.message || 'Previous rotated endpoint cleanup failed.');
    }
  }

  return {
    action: 'SYNCED_EXISTING',
    endpoint: existingKeys.endpoint,
    cleanedPreviousEndpoint,
    ...(cleanupError ? { cleanupError } : {}),
  };
}

/**
 * Handles `VIYAAN_PUSH_SUBSCRIPTION_CHANGED` messages from `/sw.js` and persists
 * the rotated subscription to the backend without duplicate calls.
 */
export async function syncRotatedPushSubscription(
  message: { type?: string; subscription?: any; requiresResubscribe?: boolean } | null | undefined,
  opts: {
    vapidPublicKey: string;
    permission?: NotificationPermission | 'unsupported';
    lastSyncedEndpoint?: string | null;
    persistSubscription: (payload: {
      endpoint: string;
      p256dh: string;
      authSecret: string;
      deviceLabel?: string;
    }) => Promise<unknown>;
    resubscribe?: (vapidPublicKey: string) => Promise<EnsurePushSubscriptionResult>;
    detectLabel?: () => string;
  }
): Promise<{ synced: boolean; endpoint: string | null; reason: string }> {
  if (!message || message.type !== 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED') {
    return { synced: false, endpoint: null, reason: 'IGNORED_MESSAGE' };
  }

  const extracted = extractPushSubscriptionKeys(message.subscription);
  if (extracted) {
    if (opts.lastSyncedEndpoint && opts.lastSyncedEndpoint === extracted.endpoint) {
      return { synced: false, endpoint: extracted.endpoint, reason: 'ALREADY_SYNCED' };
    }
    await opts.persistSubscription({
      endpoint: extracted.endpoint,
      p256dh: extracted.p256dh,
      authSecret: extracted.authSecret,
      deviceLabel: opts.detectLabel ? opts.detectLabel() : detectDeviceLabel(),
    });
    return { synced: true, endpoint: extracted.endpoint, reason: 'PERSISTED_ROTATED_SUBSCRIPTION' };
  }

  const perm = opts.permission ?? getBrowserNotificationPermission();
  if (message.requiresResubscribe && perm === 'granted' && opts.vapidPublicKey.trim().length >= 80) {
    const fresh = opts.resubscribe
      ? await opts.resubscribe(opts.vapidPublicKey)
      : await ensureBrowserPushSubscription(opts.vapidPublicKey);
    await opts.persistSubscription({
      endpoint: fresh.endpoint,
      p256dh: fresh.p256dh,
      authSecret: fresh.authSecret,
      deviceLabel: fresh.deviceLabel,
    });
    return { synced: true, endpoint: fresh.endpoint, reason: 'RESUBSCRIBED_AND_PERSISTED' };
  }

  return { synced: false, endpoint: null, reason: 'NO_USABLE_SUBSCRIPTION' };
}

export async function subscribeCurrentBrowserToPush(vapidPublicKey: string): Promise<{
  endpoint: string;
  p256dh: string;
  authSecret: string;
  deviceLabel: string;
  userAgent: string;
}> {
  const res = await ensureBrowserPushSubscription(vapidPublicKey);
  return {
    endpoint: res.endpoint,
    p256dh: res.p256dh,
    authSecret: res.authSecret,
    deviceLabel: res.deviceLabel,
    userAgent: res.userAgent,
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

export type TwelveStatePushStatus =
  | 'Permission Required'
  | 'Permission Denied'
  | 'Device Not Registered'
  | 'Token Active'
  | 'Queued'
  | 'Processing'
  | 'Provider Accepted'
  | 'Delivery Unconfirmed'
  | 'Display Requested'
  | 'Clicked'
  | 'Failed'
  | 'Suppressed';

/**
 * Resolves the exact 12-state truthful notification delivery status by combining local
 * browser permission & registration state with backend outbox/provider/SW telemetry.
 * Never claims Android OS display confirmation merely because a provider accepted HTTP 2xx.
 */
export function resolveTwelveStatePushStatus(input: {
  permission: NotificationPermission | 'unsupported';
  thisDeviceSubscribed: boolean;
  server?: CustomerPushServerDiagnostics | null;
}): {
  status: TwelveStatePushStatus;
  tone: 'success' | 'info' | 'warning' | 'error';
  detail: string;
} {
  if (input.permission === 'denied') {
    return {
      status: 'Permission Denied',
      tone: 'warning',
      detail: 'Browser notifications are blocked in site settings. Your permanent in-app inbox still receives every update.',
    };
  }
  if (input.permission === 'default') {
    return {
      status: 'Permission Required',
      tone: 'info',
      detail: 'Enable browser notifications when ready to receive updates on this device.',
    };
  }
  if (input.permission === 'unsupported') {
    return {
      status: 'Device Not Registered',
      tone: 'warning',
      detail: 'This browser does not support background Web Push. Your in-app inbox remains active.',
    };
  }
  if (!input.thisDeviceSubscribed) {
    return {
      status: 'Device Not Registered',
      tone: 'warning',
      detail: 'Permission is granted, but this browser does not have an active verified registration token yet. Click Re-register This Device.',
    };
  }

  const stage = input.server?.honestDeliveryStage;
  switch (stage) {
    case 'CLICKED':
      return { status: 'Clicked', tone: 'success', detail: 'Latest push notification was opened on a registered device.' };
    case 'DISPLAY_REQUESTED':
      return { status: 'Display Requested', tone: 'success', detail: 'Service worker requested OS notification display (actual OS rendering depends on device settings).' };
    case 'PROVIDER_ACCEPTED':
      return { status: 'Provider Accepted', tone: 'success', detail: 'Push service accepted delivery and service worker acknowledged receipt.' };
    case 'DELIVERY_UNCONFIRMED':
      return { status: 'Delivery Unconfirmed', tone: 'info', detail: 'Push provider accepted the message; OS display receipt has not been confirmed yet.' };
    case 'PROCESSING':
      return { status: 'Processing', tone: 'info', detail: 'Communication worker is currently dispatching this push notification.' };
    case 'QUEUED':
      return {
        status: 'Queued',
        tone: input.server?.worker?.workerStatus === 'WORKER_NOT_RUNNING' ? 'warning' : 'info',
        detail:
          input.server?.worker?.workerStatus === 'WORKER_NOT_RUNNING'
            ? 'Notification is queued, but no persistent communication worker heartbeat is active.'
            : 'Notification is queued for background delivery.',
      };
    case 'FAILED':
      return {
        status: 'Failed',
        tone: 'error',
        detail: input.server?.lastDeliveryError || 'Latest push delivery attempt failed; try Re-register This Device.',
      };
    case 'SUPPRESSED':
      return {
        status: 'Suppressed',
        tone: 'warning',
        detail: 'Push delivery was suppressed by customer preference, quiet hours, or consent policy.',
      };
    case 'TOKEN_ACTIVE':
    default:
      return {
        status: 'Token Active',
        tone: 'success',
        detail: `This browser is registered (${input.server?.activeTransport || 'ACTIVE'}) and ready to receive notifications.`,
      };
  }
}

/**
 * Firebase Cloud Messaging (FCM) Browser Client for Customer Relationship Spaces (/r/:token)
 *
 * Architectural Guarantees:
 * - Isolated strictly to customer Relationship Space browser activation.
 * - Reads ONLY public `VITE_FIREBASE_*` environment variables (never server secrets).
 * - Initializes Firebase App at most once (singleton named app `viyaan-customer-fcm-web`).
 * - Reuses the single authoritative `/sw.js` service worker registration (zero competing SWs).
 * - Safely handles unsupported browsers, missing configuration, denied permissions,
 *   conflicting legacy VAPID PushSubscriptions, token refreshes, and backend persistence errors.
 * - Implements the exact 8-state persistent activation lifecycle:
 *   NOT_ENABLED | PERMISSION_REQUESTED | PERMISSION_DENIED | ACTIVATING |
 *   TOKEN_REGISTERING | ACTIVE | ERROR | UNSUPPORTED
 * - NEVER marks state as ACTIVE merely because browser permission is granted;
 *   ACTIVE is reached strictly after backend token confirmation succeeds.
 */
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import type { Messaging } from 'firebase/messaging';
import {
  detectDeviceLabel,
  doesSubscriptionMatchVapidKey,
  ensureBrowserPushSubscription,
  getBrowserNotificationPermission,
  isWebPushSupported,
  registerNotificationServiceWorker,
} from './webPushClient';

type FirebaseMessagingSdk = typeof import('firebase/messaging');
let firebaseMessagingSdkPromise: Promise<FirebaseMessagingSdk> | null = null;

function loadFirebaseMessagingSdk(): Promise<FirebaseMessagingSdk> {
  if (!firebaseMessagingSdkPromise) {
    firebaseMessagingSdkPromise = import('firebase/messaging');
  }
  return firebaseMessagingSdkPromise;
}

export type CustomerNotificationActivationState =
  | 'NOT_ENABLED'
  | 'PERMISSION_REQUESTED'
  | 'PERMISSION_DENIED'
  | 'ACTIVATING'
  | 'TOKEN_REGISTERING'
  | 'ACTIVE'
  | 'ERROR'
  | 'UNSUPPORTED';

export type FcmClientPlatform = 'ANDROID_CHROME' | 'WINDOWS_CHROME' | 'EDGE' | 'IOS_PWA' | 'WEB';

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  vapidKey: string;
}

export interface FirebaseConfigResolution {
  isConfigured: boolean;
  config: FirebaseClientConfig | null;
  missingKeys: string[];
}

export interface ForegroundPushPayload {
  source: 'FCM' | 'WEB_PUSH';
  title: string;
  body: string;
  url: string;
  icon?: string;
  image?: string;
  tag?: string;
  notificationId?: string;
  category?: string;
  timestamp: number;
}

const FIREBASE_CLIENT_APP_NAME = 'viyaan-customer-fcm-web';
const FCM_TOKEN_HINT_PREFIX = 'viyaan_fcm_tok_hint_v1:';

const REQUIRED_VITE_FIREBASE_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_VAPID_KEY',
] as const;

function readRawViteEnv(overrideEnv?: Record<string, string | undefined>): Record<string, string | undefined> {
  if (overrideEnv) return overrideEnv;
  try {
    const metaEnv = (import.meta as any)?.env;
    if (metaEnv && typeof metaEnv === 'object') {
      return metaEnv as Record<string, string | undefined>;
    }
  } catch {}
  return {};
}

/**
 * Reads and validates public Firebase Web SDK environment variables.
 * Never throws when variables are missing; returns structured missing keys for safe fallback.
 */
export function resolveFirebaseClientConfig(
  overrideEnv?: Record<string, string | undefined>
): FirebaseConfigResolution {
  const env = readRawViteEnv(overrideEnv);
  const missingKeys: string[] = [];
  for (const key of REQUIRED_VITE_FIREBASE_KEYS) {
    const val = typeof env[key] === 'string' ? env[key]!.trim() : '';
    if (!val) missingKeys.push(key);
  }
  if (missingKeys.length > 0) {
    return { isConfigured: false, config: null, missingKeys };
  }
  return {
    isConfigured: true,
    missingKeys: [],
    config: {
      apiKey: env.VITE_FIREBASE_API_KEY!.trim(),
      authDomain: env.VITE_FIREBASE_AUTH_DOMAIN!.trim(),
      projectId: env.VITE_FIREBASE_PROJECT_ID!.trim(),
      storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET!.trim(),
      messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID!.trim(),
      appId: env.VITE_FIREBASE_APP_ID!.trim(),
      vapidKey: env.VITE_FIREBASE_VAPID_KEY!.trim(),
    },
  };
}

export function isFirebaseMessagingConfigured(overrideEnv?: Record<string, string | undefined>): boolean {
  return resolveFirebaseClientConfig(overrideEnv).isConfigured;
}

export function detectFcmPlatform(userAgent?: string): FcmClientPlatform {
  const ua =
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  if (/Edg\//i.test(ua)) return 'EDGE';
  if (/Android/i.test(ua) && /Chrome\//i.test(ua)) return 'ANDROID_CHROME';
  if (/Windows/i.test(ua) && /Chrome\//i.test(ua)) return 'WINDOWS_CHROME';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'IOS_PWA';
  return 'WEB';
}

let cachedWebApp: FirebaseApp | null = null;
let cachedMessaging: Messaging | null = null;

/**
 * Lazily initializes the named Firebase client app exactly once.
 * Never creates duplicate Firebase app instances.
 */
export function getOrInitFirebaseClientApp(cfg: FirebaseClientConfig): FirebaseApp {
  if (cachedWebApp) return cachedWebApp;
  const existing = getApps().find(a => a.name === FIREBASE_CLIENT_APP_NAME);
  if (existing) {
    cachedWebApp = existing;
    return existing;
  }
  cachedWebApp = initializeApp(
    {
      apiKey: cfg.apiKey,
      authDomain: cfg.authDomain,
      projectId: cfg.projectId,
      storageBucket: cfg.storageBucket,
      messagingSenderId: cfg.messagingSenderId,
      appId: cfg.appId,
    },
    FIREBASE_CLIENT_APP_NAME
  );
  return cachedWebApp;
}

/**
 * Checks whether the current browser environment safely supports Firebase Cloud Messaging.
 */
export async function checkFirebaseMessagingBrowserSupport(
  deps?: {
    hasWebPushSupport?: () => boolean;
    isSecureContext?: () => boolean;
    sdkIsSupported?: () => Promise<boolean>;
  }
): Promise<boolean> {
  const webPushOk = deps?.hasWebPushSupport ? deps.hasWebPushSupport() : isWebPushSupported();
  if (!webPushOk) return false;
  const secureOk =
    deps?.isSecureContext
      ? deps.isSecureContext()
      : typeof window !== 'undefined'
        ? Boolean(window.isSecureContext || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
        : false;
  if (!secureOk) return false;
  try {
    if (deps?.sdkIsSupported) return await deps.sdkIsSupported();
    const sdk = await loadFirebaseMessagingSdk();
    return await sdk.isSupported();
  } catch {
    return false;
  }
}

async function getFirebaseMessagingSafe(cfg: FirebaseClientConfig): Promise<Messaging | null> {
  const supported = await checkFirebaseMessagingBrowserSupport();
  if (!supported) return null;
  if (cachedMessaging) return cachedMessaging;
  const sdk = await loadFirebaseMessagingSdk();
  const app = getOrInitFirebaseClientApp(cfg);
  cachedMessaging = sdk.getMessaging(app);
  return cachedMessaging;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function fcmHintStorageKey(spaceToken: string): string {
  const clean = String(spaceToken || '').trim();
  const suffix = clean.length >= 16 ? clean.slice(-16) : clean;
  return `${FCM_TOKEN_HINT_PREFIX}${suffix}`;
}

export function readStoredFcmTokenHint(spaceToken: string, storage?: StorageLike | null): string | null {
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null;
    if (!store) return null;
    const v = store.getItem(fcmHintStorageKey(spaceToken));
    return v && v.trim().length >= 60 ? v.trim() : null;
  } catch {
    return null;
  }
}

export function writeStoredFcmTokenHint(
  spaceToken: string,
  fcmToken: string | null,
  storage?: StorageLike | null
): void {
  try {
    const store = storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null;
    if (!store) return;
    const key = fcmHintStorageKey(spaceToken);
    if (fcmToken && fcmToken.trim().length >= 60) {
      store.setItem(key, fcmToken.trim());
    } else {
      store.removeItem(key);
    }
  } catch {}
}

export interface FcmActivationDeps {
  spaceToken: string;
  configOverride?: FirebaseClientConfig | null;
  onStateChange?: (state: CustomerNotificationActivationState) => void;
  checkSupport?: () => Promise<boolean>;
  getPermission?: () => NotificationPermission | 'unsupported';
  requestPermission?: () => Promise<NotificationPermission>;
  getServiceWorkerRegistration?: () => Promise<{
    pushManager?: {
      getSubscription: () => Promise<any>;
    };
  }>;
  fetchFcmToken?: (vapidKey: string, swReg: any) => Promise<string | null>;
  registerTokenWithBackend: (payload: {
    token: string;
    deviceLabel: string;
    platform: FcmClientPlatform;
    previousToken?: string | null;
    replacedVapidEndpoint?: string | null;
  }) => Promise<unknown>;
  verifyTokenStatusWithBackend?: (token: string) => Promise<{ registered: boolean; status: string }>;
  revokeTokenWithBackend?: (token?: string) => Promise<unknown>;
  /** Optional legacy VAPID public key + persistence callbacks for safe automatic rollback if VAPID->FCM migration fails. */
  legacyVapidPublicKey?: string | null;
  restoreLegacyVapidSubscription?: (payload: {
    endpoint: string;
    p256dh: string;
    authSecret: string;
    deviceLabel: string;
  }) => Promise<unknown>;
  cleanupDeadVapidEndpoint?: (endpoint: string) => Promise<unknown>;
  deleteBrowserFcmToken?: () => Promise<boolean>;
  detectLabel?: () => string;
  detectPlatform?: () => FcmClientPlatform;
  storage?: StorageLike | null;
}

export interface FcmActivationOutcome {
  state: CustomerNotificationActivationState;
  token: string | null;
  replacedVapidEndpoint: string | null;
  rollbackRestored?: boolean;
  errorMessage: string | null;
}

/**
 * Explicit user-initiated FCM activation lifecycle:
 * NOT_ENABLED -> PERMISSION_REQUESTED -> ACTIVATING -> TOKEN_REGISTERING -> ACTIVE
 * (or UNSUPPORTED / PERMISSION_DENIED / ERROR).
 *
 * Safely handles existing PushSubscriptions created with a different VAPID key on `/sw.js`
 * so Android Chrome / Windows Chrome never throws `InvalidStateError`.
 */
export async function activateFcmOnCurrentBrowser(deps: FcmActivationDeps): Promise<FcmActivationOutcome> {
  const emit = (s: CustomerNotificationActivationState) => {
    try { deps.onStateChange?.(s); } catch {}
  };

  const resolvedCfg =
    deps.configOverride !== undefined
      ? { isConfigured: Boolean(deps.configOverride), config: deps.configOverride }
      : resolveFirebaseClientConfig();

  if (!resolvedCfg.isConfigured || !resolvedCfg.config) {
    emit('UNSUPPORTED');
    return {
      state: 'UNSUPPORTED',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: 'Firebase Cloud Messaging is not configured for this workspace.',
    };
  }
  const cfg = resolvedCfg.config;

  const supported = deps.checkSupport
    ? await deps.checkSupport()
    : await checkFirebaseMessagingBrowserSupport();
  if (!supported) {
    emit('UNSUPPORTED');
    return {
      state: 'UNSUPPORTED',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: 'This browser does not support Firebase push notifications.',
    };
  }

  const currentPerm = deps.getPermission ? deps.getPermission() : getBrowserNotificationPermission();
  if (currentPerm === 'unsupported') {
    emit('UNSUPPORTED');
    return {
      state: 'UNSUPPORTED',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: 'Browser notifications are not supported on this device.',
    };
  }
  if (currentPerm === 'denied') {
    emit('PERMISSION_DENIED');
    return {
      state: 'PERMISSION_DENIED',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: 'Notifications are blocked in your browser settings. Allow notifications for this site to enable alerts.',
    };
  }

  let permission: NotificationPermission = currentPerm;
  if (permission !== 'granted') {
    emit('PERMISSION_REQUESTED');
    try {
      permission = deps.requestPermission
        ? await deps.requestPermission()
        : await Notification.requestPermission();
    } catch {
      emit('ERROR');
      return {
        state: 'ERROR',
        token: null,
        replacedVapidEndpoint: null,
        errorMessage: 'Could not request browser notification permission. Please try again.',
      };
    }
    if (permission === 'denied') {
      emit('PERMISSION_DENIED');
      return {
        state: 'PERMISSION_DENIED',
        token: null,
        replacedVapidEndpoint: null,
        errorMessage: 'Notifications were blocked. You can enable them anytime in your browser site settings.',
      };
    }
    if (permission !== 'granted') {
      emit('NOT_ENABLED');
      return {
        state: 'NOT_ENABLED',
        token: null,
        replacedVapidEndpoint: null,
        errorMessage: null,
      };
    }
  }

  emit('ACTIVATING');
  let swReg: any;
  let replacedVapidEndpoint: string | null = null;
  let unsubscribedLegacyLocally = false;
  let fcmToken: string | null = null;

  // Safe rollback helper: if this browser held a working legacy VAPID PushSubscription that we
  // had to unsubscribe locally before calling Firebase getToken(), and FCM activation or backend
  // registration then fails, automatically attempt to restore a working legacy VAPID subscription
  // so the customer is never silently stranded with zero push delivery.
  const attemptLegacyVapidRollback = async (): Promise<boolean> => {
    if (!unsubscribedLegacyLocally || !replacedVapidEndpoint) return false;
    // Clear any half-created dangling FCM subscription on /sw.js first
    try {
      if (deps.deleteBrowserFcmToken) {
        await deps.deleteBrowserFcmToken().catch(() => false);
      } else if (swReg?.pushManager && typeof swReg.pushManager.getSubscription === 'function') {
        const dangling = await swReg.pushManager.getSubscription().catch(() => null);
        if (dangling && typeof dangling.unsubscribe === 'function') {
          await dangling.unsubscribe().catch(() => false);
        }
      }
    } catch {}

    const legacyKey = String(deps.legacyVapidPublicKey || '').trim();
    if (legacyKey.length >= 80 && deps.restoreLegacyVapidSubscription) {
      try {
        const restored = await ensureBrowserPushSubscription(legacyKey, {
          isSupported: () => true,
          requestPermission: async () => 'granted',
          getRegistration: async () => swReg,
          detectLabel: deps.detectLabel,
        });
        await deps.restoreLegacyVapidSubscription({
          endpoint: restored.endpoint,
          p256dh: restored.p256dh,
          authSecret: restored.authSecret,
          deviceLabel: restored.deviceLabel,
        });
        // Clean up the dead pre-rollback endpoint only AFTER the restored VAPID subscription is persisted
        if (restored.endpoint !== replacedVapidEndpoint && deps.cleanupDeadVapidEndpoint) {
          await deps.cleanupDeadVapidEndpoint(replacedVapidEndpoint).catch(() => {});
        }
        return true;
      } catch {
        // Fall through to clean up the dead unsubscribed endpoint on backend
      }
    }

    if (deps.cleanupDeadVapidEndpoint) {
      await deps.cleanupDeadVapidEndpoint(replacedVapidEndpoint).catch(() => {});
    }
    return false;
  };

  try {
    swReg = deps.getServiceWorkerRegistration
      ? await deps.getServiceWorkerRegistration()
      : await registerNotificationServiceWorker();

    // If this browser's `/sw.js` already holds a legacy VAPID PushSubscription with a different
    // applicationServerKey, unsubscribe locally first so Firebase getToken() does not throw InvalidStateError.
    if (swReg?.pushManager && typeof swReg.pushManager.getSubscription === 'function') {
      const existingSub = await swReg.pushManager.getSubscription().catch(() => null);
      if (existingSub && !doesSubscriptionMatchVapidKey(existingSub, cfg.vapidKey)) {
        if (typeof existingSub.endpoint === 'string' && existingSub.endpoint.trim()) {
          replacedVapidEndpoint = existingSub.endpoint.trim();
        }
        try {
          if (typeof existingSub.unsubscribe === 'function') {
            await existingSub.unsubscribe();
            unsubscribedLegacyLocally = true;
          }
        } catch {}
      }
    }

    if (deps.fetchFcmToken) {
      fcmToken = await deps.fetchFcmToken(cfg.vapidKey, swReg);
    } else {
      const messaging = await getFirebaseMessagingSafe(cfg);
      if (!messaging) {
        const rollbackRestored = await attemptLegacyVapidRollback();
        emit('UNSUPPORTED');
        return {
          state: 'UNSUPPORTED',
          token: null,
          replacedVapidEndpoint,
          rollbackRestored,
          errorMessage: rollbackRestored
            ? 'Firebase Messaging is unavailable in this browser; your previous browser notifications were restored.'
            : 'Firebase Messaging is unavailable in this browser.',
        };
      }
      const sdk = await loadFirebaseMessagingSdk();
      fcmToken = await sdk.getToken(messaging, {
        vapidKey: cfg.vapidKey,
        serviceWorkerRegistration: swReg,
      });
    }
  } catch (err: any) {
    const rollbackRestored = await attemptLegacyVapidRollback();
    emit('ERROR');
    return {
      state: 'ERROR',
      token: null,
      replacedVapidEndpoint,
      rollbackRestored,
      errorMessage: rollbackRestored
        ? 'Could not complete Firebase upgrade right now; your previous browser notifications were automatically restored.'
        : err?.message || 'Unable to generate browser push registration token. Please try again.',
    };
  }

  const cleanToken = typeof fcmToken === 'string' ? fcmToken.trim() : '';
  if (cleanToken.length < 60) {
    const rollbackRestored = await attemptLegacyVapidRollback();
    emit('ERROR');
    return {
      state: 'ERROR',
      token: null,
      replacedVapidEndpoint,
      rollbackRestored,
      errorMessage: rollbackRestored
        ? 'Browser did not return a Firebase token; your previous browser notifications were restored.'
        : 'Browser did not return a valid Firebase notification token. Please try again.',
    };
  }

  emit('TOKEN_REGISTERING');
  const previousToken = readStoredFcmTokenHint(deps.spaceToken, deps.storage);
  try {
    await deps.registerTokenWithBackend({
      token: cleanToken,
      deviceLabel: deps.detectLabel ? deps.detectLabel() : detectDeviceLabel(),
      platform: deps.detectPlatform ? deps.detectPlatform() : detectFcmPlatform(),
      previousToken: previousToken && previousToken !== cleanToken ? previousToken : null,
      replacedVapidEndpoint,
    });
  } catch (err: any) {
    const rollbackRestored = await attemptLegacyVapidRollback();
    emit('ERROR');
    return {
      state: 'ERROR',
      token: null,
      replacedVapidEndpoint,
      rollbackRestored,
      errorMessage: rollbackRestored
        ? 'Could not save Firebase registration to the server; your previous browser notifications were automatically restored.'
        : err?.message || 'Could not save your device notification registration. Please retry.',
    };
  }

  // Only mark ACTIVE and update token hint AFTER backend registration succeeds
  writeStoredFcmTokenHint(deps.spaceToken, cleanToken, deps.storage);
  emit('ACTIVE');
  return {
    state: 'ACTIVE',
    token: cleanToken,
    replacedVapidEndpoint,
    rollbackRestored: false,
    errorMessage: null,
  };
}

/**
 * Non-intrusive persistent restoration on Relationship Space load / page refresh.
 * NEVER triggers `Notification.requestPermission()`.
 * Verifies actual backend registration before marking ACTIVE, and automatically syncs rotated tokens.
 */
export async function restoreFcmActivationOnRefresh(deps: FcmActivationDeps): Promise<FcmActivationOutcome> {
  const emit = (s: CustomerNotificationActivationState) => {
    try { deps.onStateChange?.(s); } catch {}
  };

  const resolvedCfg =
    deps.configOverride !== undefined
      ? { isConfigured: Boolean(deps.configOverride), config: deps.configOverride }
      : resolveFirebaseClientConfig();
  if (!resolvedCfg.isConfigured || !resolvedCfg.config) {
    emit('UNSUPPORTED');
    return { state: 'UNSUPPORTED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }
  const cfg = resolvedCfg.config;

  const supported = deps.checkSupport
    ? await deps.checkSupport()
    : await checkFirebaseMessagingBrowserSupport();
  if (!supported) {
    emit('UNSUPPORTED');
    return { state: 'UNSUPPORTED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }

  const perm = deps.getPermission ? deps.getPermission() : getBrowserNotificationPermission();
  if (perm === 'unsupported') {
    emit('UNSUPPORTED');
    return { state: 'UNSUPPORTED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }
  if (perm === 'denied') {
    writeStoredFcmTokenHint(deps.spaceToken, null, deps.storage);
    emit('PERMISSION_DENIED');
    return { state: 'PERMISSION_DENIED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }
  if (perm !== 'granted') {
    emit('NOT_ENABLED');
    return { state: 'NOT_ENABLED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }

  // Permission is already granted: check if this browser actually holds a matching FCM subscription
  // without silently forcing a fresh subscription if the customer explicitly opted out or never activated.
  const previousToken = readStoredFcmTokenHint(deps.spaceToken, deps.storage);
  let swReg: any = null;
  let fcmToken: string | null = null;
  try {
    swReg = deps.getServiceWorkerRegistration
      ? await deps.getServiceWorkerRegistration()
      : await registerNotificationServiceWorker();

    if (swReg?.pushManager && typeof swReg.pushManager.getSubscription === 'function') {
      const existingSub = await swReg.pushManager.getSubscription().catch(() => null);
      if (!existingSub || !doesSubscriptionMatchVapidKey(existingSub, cfg.vapidKey)) {
        emit('NOT_ENABLED');
        return { state: 'NOT_ENABLED', token: null, replacedVapidEndpoint: null, errorMessage: null };
      }
    }

    if (deps.fetchFcmToken) {
      fcmToken = await deps.fetchFcmToken(cfg.vapidKey, swReg);
    } else {
      const messaging = await getFirebaseMessagingSafe(cfg);
      if (!messaging) {
        emit('UNSUPPORTED');
        return { state: 'UNSUPPORTED', token: null, replacedVapidEndpoint: null, errorMessage: null };
      }
      const sdk = await loadFirebaseMessagingSdk();
      fcmToken = await sdk.getToken(messaging, {
        vapidKey: cfg.vapidKey,
        serviceWorkerRegistration: swReg,
      });
    }
  } catch (err: any) {
    emit('ERROR');
    return {
      state: 'ERROR',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: err?.message || 'Unable to verify browser push registration.',
    };
  }

  const cleanToken = typeof fcmToken === 'string' ? fcmToken.trim() : '';
  if (cleanToken.length < 60) {
    emit('NOT_ENABLED');
    return { state: 'NOT_ENABLED', token: null, replacedVapidEndpoint: null, errorMessage: null };
  }

  const tokenRotated = Boolean(previousToken && previousToken !== cleanToken);

  // Authoritative backend verification first (prevents duplicate POSTs on normal refresh)
  if (!tokenRotated && deps.verifyTokenStatusWithBackend) {
    try {
      const status = await deps.verifyTokenStatusWithBackend(cleanToken);
      if (status.registered) {
        writeStoredFcmTokenHint(deps.spaceToken, cleanToken, deps.storage);
        emit('ACTIVE');
        return { state: 'ACTIVE', token: cleanToken, replacedVapidEndpoint: null, errorMessage: null };
      }
    } catch {
      // Fall through to authoritative idempotent registration attempt
    }
  }

  // Token missing on backend (e.g. rotated while tab closed or previously invalidated) -> re-register authoritatively
  emit('TOKEN_REGISTERING');
  try {
    await deps.registerTokenWithBackend({
      token: cleanToken,
      deviceLabel: deps.detectLabel ? deps.detectLabel() : detectDeviceLabel(),
      platform: deps.detectPlatform ? deps.detectPlatform() : detectFcmPlatform(),
      previousToken: tokenRotated ? previousToken : null,
    });
    writeStoredFcmTokenHint(deps.spaceToken, cleanToken, deps.storage);
    emit('ACTIVE');
    return { state: 'ACTIVE', token: cleanToken, replacedVapidEndpoint: null, errorMessage: null };
  } catch (err: any) {
    emit('ERROR');
    return {
      state: 'ERROR',
      token: null,
      replacedVapidEndpoint: null,
      errorMessage: err?.message || 'Unable to synchronize browser notification token with the server.',
    };
  }
}

export async function deactivateFcmOnCurrentBrowser(deps: {
  spaceToken: string;
  currentToken?: string | null;
  configOverride?: FirebaseClientConfig | null;
  revokeTokenWithBackend: (token?: string) => Promise<unknown>;
  deleteBrowserFcmToken?: () => Promise<boolean>;
  storage?: StorageLike | null;
}): Promise<{ state: CustomerNotificationActivationState }> {
  const tokenToRevoke = deps.currentToken || readStoredFcmTokenHint(deps.spaceToken, deps.storage) || undefined;
  try {
    if (deps.deleteBrowserFcmToken) {
      await deps.deleteBrowserFcmToken();
    } else {
      const resolved =
        deps.configOverride !== undefined
          ? { isConfigured: Boolean(deps.configOverride), config: deps.configOverride }
          : resolveFirebaseClientConfig();
      if (resolved.isConfigured && resolved.config) {
        const messaging = await getFirebaseMessagingSafe(resolved.config);
        if (messaging) {
          const sdk = await loadFirebaseMessagingSdk();
          await sdk.deleteToken(messaging).catch(() => false);
        }
      }
    }
  } catch {}

  await deps.revokeTokenWithBackend(tokenToRevoke);
  writeStoredFcmTokenHint(deps.spaceToken, null, deps.storage);
  return { state: 'NOT_ENABLED' };
}

/**
 * Deduplicates foreground notification arrivals (e.g. if both SW postMessage and Firebase
 * onMessage fire for the same logical notification ID or tag within a short window).
 */
export function createForegroundNotificationDeduper(windowMs = 15_000) {
  const seen = new Map<string, number>();
  return {
    shouldAccept(key: string | null | undefined, nowMs = Date.now()): boolean {
      const clean = String(key || '').trim();
      if (!clean) return true;
      const prev = seen.get(clean);
      if (prev !== undefined && nowMs - prev < windowMs) {
        return false;
      }
      seen.set(clean, nowMs);
      if (seen.size > 60) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      return true;
    },
  };
}

/**
 * Subscribes to Firebase SDK foreground `onMessage` events safely (returns an unsubscribe fn).
 * Gracefully no-ops when Firebase is unconfigured or unsupported.
 */
export async function subscribeForegroundFcmMessages(
  onNotification: (payload: ForegroundPushPayload) => void,
  overrideEnv?: Record<string, string | undefined>
): Promise<() => void> {
  const resolved = resolveFirebaseClientConfig(overrideEnv);
  if (!resolved.isConfigured || !resolved.config) return () => {};
  const messaging = await getFirebaseMessagingSafe(resolved.config);
  if (!messaging) return () => {};
  const sdk = await loadFirebaseMessagingSdk();

  return sdk.onMessage(messaging, msg => {
    const data = msg?.data || {};
    const notif = msg?.notification || {};
    const title = String(data.title || notif.title || 'New Notification').trim();
    const body = String(data.body || notif.body || 'You have a new update in your personal space.').trim();
    const url = String(data.url || msg?.fcmOptions?.link || '/').trim() || '/';
    const ts = Number(data.timestamp) || Date.now();
    onNotification({
      source: 'FCM',
      title,
      body,
      url,
      icon: data.icon || notif.icon || undefined,
      image: data.image || notif.image || undefined,
      tag: data.tag || undefined,
      notificationId: data.notificationId || undefined,
      category: data.category || undefined,
      timestamp: Number.isFinite(ts) ? ts : Date.now(),
    });
  });
}

// VIYAAN AI + VIYAAN CONNECT — Unified Push Service Worker (Web Push VAPID + Firebase Cloud Messaging)
// Single authoritative service worker at root scope `/` (zero competing service workers).
// Handles:
//   - Standard RFC 8291 VAPID Web Push payloads (customer & staff)
//   - Firebase Cloud Messaging (FCM HTTP v1) WebPush payloads (`data`, `notification`, `fcmOptions.link`)
//   - Foreground / background duplicate display prevention + tag deduplication window
//   - UTF-8 / Tamil / Emoji titles & bodies, safe public icons (never /uploads/*), OS default sound (`silent: false`)
//   - Same-origin validated notification click navigation & tab focus/reuse
//   - Best-effort HMAC-signed delivery telemetry & subscription rotation forwarding

const DEFAULT_PUSH_ICON = '/viyaan-ai-logo.png';
const DEFAULT_PUSH_BADGE = '/push-badge.png';
const TELEMETRY_ENDPOINT = '/api/public/push-telemetry';
const STATIC_CACHE_NAME = 'viyaan-static-shell-v1';
const DUPLICATE_TAG_WINDOW_MS = 15000;
const MAX_RECENT_TAG_ENTRIES = 50;

const recentPushTagTimestamps = new Map();

function sanitizePublicIconUrl(rawUrl, fallbackUrl) {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!candidate) return fallbackUrl;
  if (candidate.startsWith('/')) {
    if (candidate.startsWith('//') || candidate.toLowerCase().startsWith('/uploads/')) {
      return fallbackUrl;
    }
    return candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return fallbackUrl;
    if (parsed.pathname.toLowerCase().startsWith('/uploads/')) return fallbackUrl;
    return parsed.toString();
  } catch {
    return fallbackUrl;
  }
}

function sanitizePublicImageUrl(rawUrl) {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!candidate || candidate.length > 1000 || /[\r\n\0]/.test(candidate)) return undefined;
  if (candidate.startsWith('/')) {
    if (candidate.startsWith('//') || candidate.toLowerCase().startsWith('/uploads/')) {
      return undefined;
    }
    return candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.pathname.toLowerCase().startsWith('/uploads/')) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host === '[::1]') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sendPushTelemetry(receiptToken, eventName) {
  if (!receiptToken || typeof receiptToken !== 'string' || typeof fetch !== 'function') {
    return Promise.resolve();
  }
  try {
    return fetch(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptToken: receiptToken, event: eventName }),
      keepalive: true,
    })
      .then(() => undefined)
      .catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

const BLOCKED_NAV_PATH_RE =
  /^\/(?:api\/)?(?:health|healthz|ready|readyz|readiness|live|livez|liveness|metrics|status|debug|internal|webhooks)(?:\/|$)/i;
const PRIVATE_UPLOAD_PATH_RE = /^\/uploads(?:\/|$)/i;
const STAFF_ONLY_PATH_RE = /^\/(?:workspaces|crm|auth|admin|dashboard)(?:\/|$)/i;
const BACKEND_HOST_RE = /\.onrender\.com$/i;

function sanitizeSameOriginNavigationUrl(rawInput, audienceHint) {
  const fallback =
    audienceHint === 'STAFF'
      ? self.location.origin + '/workspaces'
      : self.location.origin + '/';
  const rawTarget = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (
    !rawTarget ||
    rawTarget.length > 800 ||
    /[\r\n\0]/.test(rawTarget) ||
    rawTarget.startsWith('//') ||
    rawTarget.includes('\\') ||
    /^(javascript|data|vbscript|file|blob|about):/i.test(rawTarget)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(rawTarget, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return fallback;
    }
    if (BACKEND_HOST_RE.test(parsed.hostname)) {
      return fallback;
    }
    const p = parsed.pathname || '/';
    if (p.includes('..') || BLOCKED_NAV_PATH_RE.test(p) || PRIVATE_UPLOAD_PATH_RE.test(p)) {
      return fallback;
    }
    if (/^\/(?:api|public|crm|ai|webhooks)(?:\/|$)/i.test(p)) {
      if (p === '/api/public/push-open' && audienceHint !== 'STAFF') {
        const launchTok = (parsed.searchParams.get('t') || '').trim();
        if (launchTok.length >= 12 && launchTok.length <= 512) {
          return parsed.href;
        }
      }
      return fallback;
    }
    if (audienceHint === 'CUSTOMER' && STAFF_ONLY_PATH_RE.test(p)) {
      return fallback;
    }
    if (audienceHint === 'STAFF' && (p.startsWith('/r/') || p.startsWith('/s/') || p === '/api/public/push-open')) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

function parseBoolFlag(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return false;
}

function isDuplicateRecentTag(tag) {
  if (!tag) return false;
  const now = Date.now();
  const prev = recentPushTagTimestamps.get(tag);
  if (typeof prev === 'number' && now - prev < DUPLICATE_TAG_WINDOW_MS) {
    return true;
  }
  recentPushTagTimestamps.set(tag, now);
  if (recentPushTagTimestamps.size > MAX_RECENT_TAG_ENTRIES) {
    const oldestKey = recentPushTagTimestamps.keys().next().value;
    if (oldestKey !== undefined) recentPushTagTimestamps.delete(oldestKey);
  }
  return false;
}

/**
 * Normalizes both legacy VIYAAN VAPID Web Push JSON payloads and Firebase Cloud Messaging
 * (FCM HTTP v1) WebPush payloads (`data` / `notification` / `fcmOptions`) into one clean model.
 */
function parseIncomingPushPayload(event) {
  const defaults = {
    source: 'WEB_PUSH',
    title: 'VIYAAN AI Notification',
    body: 'You have a new update in your workspace.',
    url: '/',
    icon: DEFAULT_PUSH_ICON,
    badge: DEFAULT_PUSH_BADGE,
    image: undefined,
    actionTitle: undefined,
    tag: undefined,
    notificationId: undefined,
    category: 'systemAlert',
    playSound: false,
    requireInteraction: false,
    timestamp: Date.now(),
    telemetryToken: undefined,
  };

  if (!event || !event.data) return defaults;

  try {
    const parsed = event.data.json();
    if (!parsed || typeof parsed !== 'object') return defaults;

    const fcmData = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
    const fcmNotif = parsed.notification && typeof parsed.notification === 'object' ? parsed.notification : {};
    const fcmOptions = parsed.fcmOptions && typeof parsed.fcmOptions === 'object' ? parsed.fcmOptions : {};
    const isFcm =
      fcmData.viyaanProvider === 'FCM' ||
      Boolean(parsed.from) ||
      Boolean(parsed.fcmMessageId) ||
      Boolean(parsed.fcmOptions) ||
      (Boolean(parsed.data) && !parsed.title && !parsed.body);

    const rawCompanyName = fcmData.companyName || parsed.companyName;
    const companyName = typeof rawCompanyName === 'string' && rawCompanyName.trim() ? rawCompanyName.trim().slice(0, 80) : '';
    const fallbackTitle = companyName ? companyName + ' Update' : defaults.title;
    const rawTitle = fcmData.title || fcmNotif.title || parsed.title;
    const rawBody = fcmData.body || fcmNotif.body || parsed.body;
    const rawUrl = fcmData.url || fcmOptions.link || fcmNotif.click_action || parsed.url;
    const rawIcon = fcmData.icon || fcmNotif.icon || parsed.icon;
    const rawBadge = fcmData.badge || fcmNotif.badge || parsed.badge;
    const rawImage = fcmData.image || fcmNotif.image || parsed.image;
    const rawActionTitle = fcmData.actionTitle || parsed.actionTitle;
    const rawTag = fcmData.tag || fcmNotif.tag || parsed.tag;
    const rawNotifId = fcmData.notificationId || parsed.notificationId;
    const rawCategory = fcmData.category || parsed.category;
    const rawAudience = fcmData.audienceType || parsed.audienceType;
    const normalizedAudience =
      typeof rawAudience === 'string' && rawAudience.trim().toUpperCase() === 'STAFF'
        ? 'STAFF'
        : typeof rawAudience === 'string' && rawAudience.trim().toUpperCase() === 'CUSTOMER'
          ? 'CUSTOMER'
          : isFcm
            ? 'CUSTOMER'
            : undefined;
    const rawPlaySound = fcmData.playSound !== undefined ? fcmData.playSound : parsed.playSound;
    const rawRequireInteraction =
      fcmData.requireInteraction !== undefined ? fcmData.requireInteraction : parsed.requireInteraction;
    const rawTelemetry = fcmData.telemetryToken || parsed.telemetryToken;

    const rawTs = fcmData.timestamp !== undefined ? Number(fcmData.timestamp) : parsed.timestamp;
    const parsedTs =
      typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0
        ? rawTs
        : typeof parsed.sentAt === 'string' && !Number.isNaN(Date.parse(parsed.sentAt))
          ? Date.parse(parsed.sentAt)
          : Date.now();

    return {
      source: isFcm ? 'FCM' : 'WEB_PUSH',
      companyName: companyName || undefined,
      title: typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : fallbackTitle,
      body: typeof rawBody === 'string' && rawBody.trim() ? rawBody.trim() : defaults.body,
      url: typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : defaults.url,
      icon: sanitizePublicIconUrl(rawIcon, DEFAULT_PUSH_ICON),
      badge: sanitizePublicIconUrl(rawBadge, DEFAULT_PUSH_BADGE),
      image: sanitizePublicImageUrl(rawImage),
      actionTitle: typeof rawActionTitle === 'string' && rawActionTitle.trim() ? rawActionTitle.trim().slice(0, 40) : undefined,
      tag: typeof rawTag === 'string' && rawTag.trim() ? rawTag.trim() : undefined,
      notificationId: typeof rawNotifId === 'string' && rawNotifId.trim() ? rawNotifId.trim() : undefined,
      category: typeof rawCategory === 'string' && rawCategory.trim() ? rawCategory.trim() : defaults.category,
      audienceType: normalizedAudience,
      playSound: parseBoolFlag(rawPlaySound),
      requireInteraction: parseBoolFlag(rawRequireInteraction),
      timestamp: parsedTs,
      telemetryToken: typeof rawTelemetry === 'string' && rawTelemetry.trim() ? rawTelemetry.trim() : undefined,
    };
  } catch {
    try {
      const text = event.data.text();
      if (text) defaults.body = text;
    } catch {}
    return defaults;
  }
}

self.addEventListener('install', event => {
  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(Promise.resolve(self.skipWaiting()));
  } else {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      try {
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(
            keys.filter(k => k.startsWith('viyaan-static-shell-') && k !== STATIC_CACHE_NAME).map(k => caches.delete(k))
          );
        }
      } catch {}
      await self.clients.claim();
    })()
  );
});

// Strict safe static-asset caching ONLY (hashed JS/CSS bundles + public icons/brand assets).
// SECURITY INVARIANT: NEVER caches `/api/r/*`, `/api/public/space-session/*`, `/api/public/push-open*`,
// `/api/crm/*`, `/api/saas/*`, or any private customer JSON/document response.
self.addEventListener('fetch', event => {
  if (!event || !event.request || event.request.method !== 'GET') return;
  let parsedUrl;
  try {
    parsedUrl = new URL(event.request.url);
  } catch {
    return;
  }
  if (parsedUrl.origin !== self.location.origin) return;
  const p = parsedUrl.pathname;
  const isSafeStaticAsset =
    p.startsWith('/assets/') ||
    p === '/viyaan-ai-logo.png' ||
    p === '/push-badge.png' ||
    p.startsWith('/api/public/brand-assets/');
  if (!isSafeStaticAsset || typeof caches === 'undefined') return;

  event.respondWith(
    caches.open(STATIC_CACHE_NAME).then(async cache => {
      const cached = await cache.match(event.request);
      if (cached) return cached;
      const networkResp = await fetch(event.request);
      if (networkResp && networkResp.ok && networkResp.status === 200) {
        cache.put(event.request, networkResp.clone()).catch(() => {});
      }
      return networkResp;
    })
  );
});

self.addEventListener('push', event => {
  const data = parseIncomingPushPayload(event);

  const dedupeKey = data.tag || (data.notificationId ? 'notif:' + data.notificationId : '');
  const isDuplicateTag = Boolean(dedupeKey && isDuplicateRecentTag(dedupeKey));

  const safeNavUrl = sanitizeSameOriginNavigationUrl(data.url, data.audienceType);
  let targetPathname = '/';
  let safeRelativeUrl = '/';
  try {
    const parsedSafe = new URL(safeNavUrl);
    targetPathname = parsedSafe.pathname;
    safeRelativeUrl = parsedSafe.pathname + parsedSafe.search + parsedSafe.hash;
  } catch {}
  const resolvedAudience =
    data.audienceType ||
    (targetPathname === '/api/public/push-open' || targetPathname.startsWith('/r/') || targetPathname.startsWith('/s/')
      ? 'CUSTOMER'
      : targetPathname.startsWith('/workspaces/')
        ? 'STAFF'
        : undefined);

  const notificationData = {
    url: safeRelativeUrl,
    category: data.category,
    source: data.source,
    ...(resolvedAudience ? { audienceType: resolvedAudience } : {}),
  };
  if (data.notificationId) {
    notificationData.notificationId = data.notificationId;
  }
  if (data.telemetryToken) {
    notificationData.telemetryToken = data.telemetryToken;
  }

  // Explicitly set silent: false so Android Chrome / Windows Chrome / Edge use the OS default
  // notification sound wherever permitted by device & OS settings (never silently suppressed).
  const baseOptions = {
    body: data.body,
    icon: data.icon,
    badge: data.badge,
    timestamp: data.timestamp,
    data: notificationData,
    renotify: Boolean(data.tag),
    requireInteraction: Boolean(data.requireInteraction),
    silent: false,
    vibrate: [200, 100, 200],
  };
  if (data.tag) {
    baseOptions.tag = data.tag;
  }
  const options = { ...baseOptions };
  if (data.image) {
    options.image = data.image;
  }
  if (data.actionTitle) {
    options.actions = [{ action: 'open', title: data.actionTitle }];
  }

  const handlePushDelivery = async () => {
    let clientList = [];
    try {
      clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    } catch {
      clientList = [];
    }

    // Deduplicate identical logical push tags arriving within a short window while staying
    // compliant with Chrome's `userVisibleOnly: true` requirement:
    // - If any same-origin window client is visible, suppress completely (zero Chrome penalty).
    // - If no window client is visible (closed/background tab), silently replace the existing
    //   same-tag notification (`renotify: false, silent: true`) so Chrome never displays its
    //   generic "This site has been updated in the background" fallback and never re-alerts.
    if (isDuplicateTag) {
      const hasAnyVisibleClient = clientList.some(c => c && c.visibilityState === 'visible');
      if (!hasAnyVisibleClient && data.tag) {
        await self.registration
          .showNotification(data.title, {
            ...options,
            renotify: false,
            silent: true,
            vibrate: undefined,
          })
          .catch(() => undefined);
      }
      return;
    }

    const telemetryReceivedPromise = sendPushTelemetry(data.telemetryToken, 'SERVICE_WORKER_RECEIVED');

    // Detect if the exact customer Relationship Space tab is actively visible & focused in foreground.
    // For FCM foreground tabs, deliver via in-app foreground notification banner + refresh without
    // spawning a duplicate OS notification banner (Chrome permits omitting showNotification when a
    // same-origin window client has visibilityState === 'visible').
    const isCustomerPushLaunch = targetPathname === '/api/public/push-open';
    let hasFocusedMatchingRelationshipTab = false;
    for (const client of clientList) {
      let matchesSpace = false;
      try {
        const parsedClient = new URL(client.url);
        const isCustomerSpaceTab =
          parsedClient.pathname.startsWith('/r/') || parsedClient.pathname.startsWith('/s/');
        const exactPathMatch =
          (targetPathname.startsWith('/r/') || targetPathname.startsWith('/s/')) &&
          parsedClient.pathname === targetPathname;
        if (
          parsedClient.origin === self.location.origin &&
          (exactPathMatch || (isCustomerPushLaunch && isCustomerSpaceTab)) &&
          client.visibilityState === 'visible' &&
          client.focused === true
        ) {
          matchesSpace = true;
          hasFocusedMatchingRelationshipTab = true;
        }
      } catch {}

      try {
        client.postMessage({
          type: 'VIYAAN_PUSH_RECEIVED',
          source: data.source,
          foregroundHandled: data.source === 'FCM' && matchesSpace,
          payload: {
            title: data.title,
            body: data.body,
            url: data.url,
            icon: data.icon,
            image: data.image,
            tag: data.tag,
            notificationId: data.notificationId,
            category: data.category,
            playSound: data.playSound,
            timestamp: data.timestamp,
          },
        });
      } catch {}
    }

    const shouldShowOsNotification = !(data.source === 'FCM' && hasFocusedMatchingRelationshipTab);
    if (shouldShowOsNotification) {
      await self.registration
        .showNotification(data.title, options)
        .catch(() =>
          // Graceful fallback: preserve icon, badge, tag, sound, and click data even if image/actions fail
          self.registration.showNotification(data.title, baseOptions)
        )
        .catch(() =>
          self.registration.showNotification(data.title, {
            body: data.body,
            timestamp: data.timestamp,
            silent: false,
            data: notificationData,
          })
        )
        .then(() => sendPushTelemetry(data.telemetryToken, 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED'))
        .catch(() => undefined);
    }

    await telemetryReceivedPromise;
  };

  event.waitUntil(handlePushDelivery());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const notifData = (event.notification && event.notification.data) || {};
  const rawTarget = notifData.url || '/';
  const audienceHint =
    notifData.audienceType === 'STAFF' || notifData.audienceType === 'CUSTOMER'
      ? notifData.audienceType
      : undefined;
  const telemetryToken = typeof notifData.telemetryToken === 'string' ? notifData.telemetryToken : undefined;
  const resolvedUrl = sanitizeSameOriginNavigationUrl(rawTarget, audienceHint);
  let targetPathname = '/';
  try {
    targetPathname = new URL(resolvedUrl).pathname;
  } catch {}

  const isSignedPushLauncher = targetPathname === '/api/public/push-open';
  const isStaffTarget = audienceHint === 'STAFF' || targetPathname.startsWith('/workspaces/');

  const navigateOrOpen = () =>
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      let exactPathClient = null;
      let matchingSpaceOrWorkspaceClient = null;
      let sameOriginClient = null;
      for (const client of clientList) {
        try {
          const parsedClient = new URL(client.url);
          if (parsedClient.origin !== self.location.origin) continue;
          if (!sameOriginClient && 'focus' in client) {
            sameOriginClient = client;
          }
          if (parsedClient.pathname === targetPathname && 'focus' in client) {
            exactPathClient = client;
            break;
          }
          if (!matchingSpaceOrWorkspaceClient && 'focus' in client) {
            const isClientCustomerSpace =
              parsedClient.pathname.startsWith('/s/') || parsedClient.pathname.startsWith('/r/');
            const isClientStaffWorkspace = parsedClient.pathname.startsWith('/workspaces/');
            if (isSignedPushLauncher && isClientCustomerSpace) {
              matchingSpaceOrWorkspaceClient = client;
            } else if (isStaffTarget && isClientStaffWorkspace) {
              matchingSpaceOrWorkspaceClient = client;
            } else if (
              !isStaffTarget &&
              (targetPathname.startsWith('/r/') || targetPathname.startsWith('/s/')) &&
              isClientCustomerSpace
            ) {
              matchingSpaceOrWorkspaceClient = client;
            }
          }
        } catch {}
      }

      const chosen = isSignedPushLauncher
        ? matchingSpaceOrWorkspaceClient || sameOriginClient
        : exactPathClient || matchingSpaceOrWorkspaceClient || sameOriginClient;
      if (chosen) {
        if (!isSignedPushLauncher) {
          try {
            chosen.postMessage({
              type: 'VIYAAN_NOTIFICATION_CLICKED',
              url: resolvedUrl,
              deepLink: resolvedUrl,
              notificationId: notifData.notificationId || null,
              audienceType: audienceHint || null,
            });
          } catch {}
        }
        if ((isSignedPushLauncher || chosen.url !== resolvedUrl) && 'navigate' in chosen) {
          return Promise.resolve(chosen.navigate(resolvedUrl))
            .then(navigated => (navigated && 'focus' in navigated ? navigated.focus() : chosen.focus()))
            .catch(() => (self.clients.openWindow ? self.clients.openWindow(resolvedUrl) : undefined));
        }
        return Promise.resolve(chosen.focus()).catch(() =>
          self.clients.openWindow ? self.clients.openWindow(resolvedUrl) : undefined
        );
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(resolvedUrl);
      }
      return undefined;
    });

  event.waitUntil(
    Promise.all([
      sendPushTelemetry(telemetryToken, 'NOTIFICATION_CLICKED'),
      navigateOrOpen(),
    ])
  );
});

self.addEventListener('notificationclose', event => {
  if (event && typeof event.waitUntil === 'function') {
    event.waitUntil(Promise.resolve());
  }
});

self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil(
    (async () => {
      try {
        let activeSub = event.newSubscription || null;
        if (!activeSub) {
          const appServerKey = event.oldSubscription?.options?.applicationServerKey || null;
          if (appServerKey) {
            activeSub = await self.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: appServerKey,
            });
          }
        }
        let serializedSub = null;
        if (activeSub) {
          const json = typeof activeSub.toJSON === 'function' ? activeSub.toJSON() : activeSub;
          serializedSub = {
            endpoint: json.endpoint || activeSub.endpoint,
            keys: json.keys || {},
            p256dh: (json.keys && json.keys.p256dh) || '',
            authSecret: (json.keys && json.keys.auth) || '',
          };
        }
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({
            type: 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED',
            subscription: serializedSub,
            requiresResubscribe: !serializedSub,
          });
        }
      } catch {
        try {
          const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          for (const client of clients) {
            client.postMessage({
              type: 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED',
              subscription: null,
              requiresResubscribe: true,
            });
          }
        } catch {}
      }
    })()
  );
});

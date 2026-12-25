// VIYAAN AI + VIYAAN CONNECT — Standards-Based Web Push Service Worker (RFC 8291 / RFC 8292)
// Handles encrypted push payloads, safe public icon/badge fallbacks, best-effort HMAC-signed
// delivery telemetry, tag deduplication, deep-link routing, and subscription renewal.

const DEFAULT_PUSH_ICON = '/viyaan-ai-logo.png';
const DEFAULT_PUSH_BADGE = '/push-badge.png';
const TELEMETRY_ENDPOINT = '/api/public/push-telemetry';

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

function sanitizeSameOriginNavigationUrl(rawInput) {
  const fallback = self.location.origin + '/';
  const rawTarget = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!rawTarget || rawTarget.startsWith('//') || /^(javascript|data|vbscript):/i.test(rawTarget)) {
    return fallback;
  }
  try {
    const parsed = new URL(rawTarget, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let data = {
    title: 'VIYAAN AI Notification',
    body: 'You have a new update in your workspace.',
    url: '/',
    icon: DEFAULT_PUSH_ICON,
    badge: DEFAULT_PUSH_BADGE,
    tag: undefined,
    category: 'systemAlert',
    playSound: false,
    requireInteraction: false,
    timestamp: Date.now(),
    telemetryToken: undefined,
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      const parsedTs =
        typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)
          ? parsed.timestamp
          : typeof parsed.sentAt === 'string' && !Number.isNaN(Date.parse(parsed.sentAt))
            ? Date.parse(parsed.sentAt)
            : Date.now();
      data = {
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : data.title,
        body: typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body.trim() : data.body,
        url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : data.url,
        icon: sanitizePublicIconUrl(parsed.icon, DEFAULT_PUSH_ICON),
        badge: sanitizePublicIconUrl(parsed.badge, DEFAULT_PUSH_BADGE),
        tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag.trim() : undefined,
        category: typeof parsed.category === 'string' ? parsed.category : 'systemAlert',
        playSound: Boolean(parsed.playSound),
        requireInteraction: Boolean(parsed.requireInteraction),
        timestamp: parsedTs,
        telemetryToken:
          typeof parsed.telemetryToken === 'string' && parsed.telemetryToken.trim()
            ? parsed.telemetryToken.trim()
            : undefined,
      };
    }
  } catch {
    if (event.data) {
      try {
        const text = event.data.text();
        if (text) data.body = text;
      } catch {}
    }
  }

  const notificationData = {
    url: data.url,
    category: data.category,
  };
  if (data.telemetryToken) {
    notificationData.telemetryToken = data.telemetryToken;
  }

  // Explicitly set silent: false so Chrome/Edge/Android use the browser/OS default
  // notification sound wherever permitted by device & OS settings (never silently suppressed).
  const options = {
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
    options.tag = data.tag;
  }

  const showWithFallback = () =>
    self.registration
      .showNotification(data.title, options)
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

  const notifyClients = () =>
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(clientList => {
        for (const client of clientList) {
          try {
            client.postMessage({
              type: 'VIYAAN_PUSH_RECEIVED',
              payload: {
                title: data.title,
                body: data.body,
                url: data.url,
                icon: data.icon,
                tag: data.tag,
                category: data.category,
                playSound: data.playSound,
                timestamp: data.timestamp,
              },
            });
          } catch {}
        }
      })
      .catch(() => undefined);

  event.waitUntil(
    Promise.all([
      sendPushTelemetry(data.telemetryToken, 'SERVICE_WORKER_RECEIVED'),
      showWithFallback(),
      notifyClients(),
    ])
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const notifData = (event.notification && event.notification.data) || {};
  const rawTarget = notifData.url || '/';
  const telemetryToken = typeof notifData.telemetryToken === 'string' ? notifData.telemetryToken : undefined;
  const resolvedUrl = sanitizeSameOriginNavigationUrl(rawTarget);
  let targetPathname = '/';
  try {
    targetPathname = new URL(resolvedUrl).pathname;
  } catch {}

  const navigateOrOpen = () =>
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      let exactPathClient = null;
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
        } catch {}
      }

      const chosen = exactPathClient || sameOriginClient;
      if (chosen) {
        try {
          chosen.postMessage({
            type: 'VIYAAN_NOTIFICATION_CLICKED',
            url: resolvedUrl,
            deepLink: rawTarget,
          });
        } catch {}
        if (chosen.url !== resolvedUrl && 'navigate' in chosen) {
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

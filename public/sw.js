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
    telemetryToken: undefined,
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = {
        title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : data.title,
        body: typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body.trim() : data.body,
        url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : data.url,
        icon: sanitizePublicIconUrl(parsed.icon, DEFAULT_PUSH_ICON),
        badge: sanitizePublicIconUrl(parsed.badge, DEFAULT_PUSH_BADGE),
        tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag.trim() : undefined,
        category: typeof parsed.category === 'string' ? parsed.category : 'systemAlert',
        playSound: Boolean(parsed.playSound),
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

  const options = {
    body: data.body,
    icon: data.icon,
    badge: data.badge,
    data: notificationData,
    renotify: Boolean(data.tag),
    silent: false,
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
  let resolvedUrl = self.location.origin + '/';
  try {
    resolvedUrl = new URL(rawTarget, self.location.origin).href;
  } catch {}

  const navigateOrOpen = () =>
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        try {
          const clientOrigin = new URL(client.url).origin;
          if (clientOrigin === self.location.origin && 'focus' in client) {
            if (client.url !== resolvedUrl && 'navigate' in client) {
              return client.navigate(resolvedUrl).then(() => client.focus());
            }
            return client.focus();
          }
        } catch {}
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
        const appServerKey = event.oldSubscription?.options?.applicationServerKey || null;
        let serializedSub = null;
        if (appServerKey) {
          const newSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey,
          });
          if (newSub) {
            const json = newSub.toJSON();
            serializedSub = {
              endpoint: json.endpoint || newSub.endpoint,
              keys: json.keys || {},
              p256dh: (json.keys && json.keys.p256dh) || '',
              authSecret: (json.keys && json.keys.auth) || '',
            };
          }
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

// VIYAAN AI + VIYAAN CONNECT — Standards-Based Web Push Service Worker (RFC 8291 / RFC 8292)
// Handles encrypted push payloads, tag deduplication, deep-link routing (with query params),
// subscription renewal (pushsubscriptionchange), and opt-in in-app notification sound bridge.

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
    icon: '/viyaan-ai-logo.png',
    tag: undefined,
    category: 'systemAlert',
    playSound: false,
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = {
        title: parsed.title || data.title,
        body: parsed.body || data.body,
        url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : data.url,
        icon: typeof parsed.icon === 'string' && parsed.icon.trim() ? parsed.icon.trim() : data.icon,
        tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag.trim() : undefined,
        category: typeof parsed.category === 'string' ? parsed.category : 'systemAlert',
        playSound: Boolean(parsed.playSound),
      };
    }
  } catch {
    if (event.data) {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: data.icon,
    badge: data.icon,
    data: { url: data.url, category: data.category },
    renotify: Boolean(data.tag),
    silent: false,
  };
  if (data.tag) {
    options.tag = data.tag;
  }

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title, options),
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
        for (const client of clientList) {
          client.postMessage({
            type: 'VIYAAN_PUSH_RECEIVED',
            payload: data,
          });
        }
      }),
    ])
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const rawTarget = (event.notification && event.notification.data && event.notification.data.url) || '/';
  const resolvedUrl = new URL(rawTarget, self.location.origin).href;

  event.waitUntil(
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
    })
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

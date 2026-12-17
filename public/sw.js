// VIYAAN CONNECT — Standards-based Web Push Service Worker
// Handles push payloads, tag deduplication, and deep-link navigation to the exact customer Personal Space.

self.addEventListener('push', event => {
  let data = {
    title: 'New Update',
    body: 'You have a new update in your personal space.',
    url: '/',
    icon: '/viyaan-ai-logo.png',
    tag: undefined,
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
    data: { url: data.url },
    renotify: false,
  };
  if (data.tag) {
    options.tag = data.tag;
  }

  event.waitUntil(self.registration.showNotification(data.title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = (event.notification && event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if (client.url.endsWith(targetUrl) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

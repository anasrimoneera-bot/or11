// 推送通知 Service Worker：充值审核等提醒（手机 Chrome 关着网页也能收到）
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: '提醒', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'B2BSXLJ 提醒', {
    body: d.body || '',
    icon: '/logo.png',
    badge: '/favicon.png',
    tag: d.tag || 'notice',
    renotify: true,             // 同一个 tag 再来也要重新响铃 / 震动
    requireInteraction: true,   // 电脑端不自动消失，必须点掉
    vibrate: [300, 100, 300, 100, 600],
    data: { url: d.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (new URL(c.url).origin === self.location.origin) {
        await c.focus();
        if ('navigate' in c) return c.navigate(url);
        return;
      }
    }
    return self.clients.openWindow(url);
  })());
});

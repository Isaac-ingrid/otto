// No task text, links or credentials are ever carried in a notification. Opening it returns
// to the ordinary authenticated workspace, which remains authoritative for pending decisions.
const TARGET_URL_RE = /^\/app(?:\/(?:threads|roles)\/[A-Za-z0-9_-]{1,64})?$/;

function safeAppTarget(rawUrl, fallback) {
  return typeof rawUrl === 'string' && TARGET_URL_RE.test(rawUrl) ? rawUrl : fallback;
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let message = {};
    try { message = event.data?.json() ?? {}; } catch { /* generic wake-up */ }
    const attention = message.kind === 'attention';
    const safeTargetUrl = safeAppTarget(message.url, '/app');
    await self.registration.showNotification('Otto', {
      body: message.kind === 'test' ? 'Test notification · 测试通知已送达' :
        message.kind === 'health' ? 'Health check update · 自检状态有更新' :
        message.kind === 'digest' ? 'Overnight summary ready · 昨夜进展汇总已就绪' :
        attention ? 'A decision needs you · 有待处理事项' : 'A task has finished · 有任务已完成',
      tag: typeof message.tag === 'string' && message.tag.length < 256 ? message.tag : 'otto-update',
      icon: '/brand/otto-avatar.png',
      data: { url: safeTargetUrl },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const targetUrl = safeAppTarget(event.notification?.data?.url, '/app/');
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const sameOrigin = windows.filter((client) => {
      try { return new URL(client.url).origin === self.location.origin; } catch { return false; }
    });
    const existing =
      sameOrigin.find((client) => new URL(client.url).pathname.startsWith('/app')) ??
      sameOrigin.find((client) => new URL(client.url).pathname === '/');
    if (existing) {
      const currentPath = new URL(existing.url).pathname;
      const needsNavigate =
        currentPath === '/' ||
        (targetUrl !== '/app' && targetUrl !== '/app/' && currentPath !== targetUrl);
      if (needsNavigate) {
        if (typeof existing.navigate !== 'function') {
          return self.clients.openWindow(targetUrl);
        }
        try {
          await existing.navigate(targetUrl);
        } catch {
          return self.clients.openWindow(targetUrl);
        }
      }
      return existing.focus();
    }
    return self.clients.openWindow(targetUrl);
  })());
});

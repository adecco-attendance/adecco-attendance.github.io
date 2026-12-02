// 앱 설치(안드로이드 '설치') 조건용 서비스 워커 (2026-12-02)
// 화면 파일을 저장(캐시)하지 않음 → 항상 서버의 최신 파일을 씀.
// 페이지 열기 요청만 받아서 그대로 서버로 보내고, 인터넷이 끊겼을 때만 안내 문구를 보여 줌.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(() => new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>아데코 근태</title><body style="font-family:sans-serif;text-align:center;padding:80px 20px;background:#FFC7BF;color:#2a1714">'
      + '<h2>인터넷에 연결되어 있지 않아요</h2><p>연결을 확인한 뒤 다시 열어 주세요.</p>'
      + '<button onclick="location.reload()" style="margin-top:16px;border:0;border-radius:999px;padding:12px 28px;background:#E30613;color:#fff;font-size:16px;font-weight:700">다시 시도</button></body>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    )),
  );
});

// 앱 푸시 알림 (2026-12-02): 서버(send-push)가 보낸 알림을 휴대폰에 표시, 누르면 앱을 열고 해당 화면으로
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || '아데코 근태', {
    body: d.body || '', tag: d.tag || undefined, data: { url: d.url || './' },
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const c = list.find((w) => w.url.startsWith(self.registration.scope));
    if (c) return c.focus().then((w) => (w && w.navigate ? w.navigate(url) : w)).catch(() => self.clients.openWindow(url));
    return self.clients.openWindow(url);
  }));
});

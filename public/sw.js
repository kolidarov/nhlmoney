// Минимальный service worker: делает сайт устанавливаемым как приложение (PWA).
// Закрытый контент намеренно НЕ кэшируется — доступ всегда проверяется сервером по подписке.
const OFFLINE = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Нет связи</title></head><body style="font-family:-apple-system,Roboto,Arial,sans-serif;max-width:393px;margin:0 auto;padding:56px 24px"><h2>Нет подключения</h2><p>Проверьте интернет и откройте приложение снова.</p></body></html>';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } })));
});

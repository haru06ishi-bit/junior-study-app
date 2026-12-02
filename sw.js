const CACHE_NAME = 'study-app-shell-v0.48.2';
const HOME_PATH = '/';
const APP_SHELL = [
  HOME_PATH,
  '/style.css?v=0.48.2',
  '/reorder-grading.js?v=0.48.2',
  '/app.js?v=0.48.2',
  '/answer-history.js?v=0.48.2',
  '/exam-scope.js?v=0.48.2',
  '/recall-ladder.js?v=0.48.2',
  '/storage-guard.js?v=0.48.2',
  '/manifest.webmanifest',
  '/data/curriculum.js?v=0.48.2',
  '/data/questions.js?v=0.48.2',
  '/data/question-supplement-v0449.js?v=0.48.2',
  '/data/question-supplement-v0450.js?v=0.48.2',
  '/data/question-supplement-v0451.js?v=0.48.2',
  '/data/question-supplement-v0452.js?v=0.48.2',
  '/data/question-supplement-v0453.js?v=0.48.2',
  '/data/question-supplement-v0454.js?v=0.48.2',
  '/data/question-supplement-v0455.js?v=0.48.2',
  '/data/question-supplement-v0456.js?v=0.48.2',
  '/data/question-supplement-v0457.js?v=0.48.2',
  '/data/question-supplement-v0458.js?v=0.48.2',
  '/data/question-supplement-v0459.js?v=0.48.2',
  '/data/question-supplement-v0460.js?v=0.48.2',
  '/data/question-supplement-v0461.js?v=0.48.2',
  '/data/question-supplement-v0464.js?v=0.48.2',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(res => {
        // 404/500 などをオフライン用の画面として保存しない（v0.47.6）
        if (res.ok && url.pathname === HOME_PATH) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(HOME_PATH, copy));
        }
        return res;
      }).catch(() => caches.match(HOME_PATH))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(cached => cached || fetch(req).then(res => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then(c => c.put(req, copy));
      }
      return res;
    }))
  );
});

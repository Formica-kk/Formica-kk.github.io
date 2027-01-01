/**
 * service-worker.js
 * アプリシェルをキャッシュし、完全オフラインでも記録画面が開けるようにする。
 * キャッシュバージョンを上げると、次回オンライン時に新しいシェルへ更新される。
 */
const CACHE_NAME = 'collector-app-shell-v7-fieldrune';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './leaflet.js',
  './leaflet.css',
  './fieldmap.js',
  './app.js',
  './gps.js',
  './db.js',
  './sync.js',
  './idlogic.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

const shellUrls = new Set(APP_SHELL.map(path => new URL(path, self.registration.scope).href));
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll([...shellUrls].map(url => new Request(url, {cache:'reload'})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter(k => k.startsWith('collector-app-shell-') && k !== CACHE_NAME);
    await Promise.all(old.map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

// アプリのファイルだけを対象とし、保存した地図や同期通信には介入しない。
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  url.search = '';
  if (!shellUrls.has(url.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(url.href)) || fetch(event.request);
  })());
});

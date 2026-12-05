// Service worker TermHub: precache app-shell, показ push-уведомлений о звонке
// терминала и фокус/открытие вкладки по клику. Собирается отдельным rollup-входом
// (vite.config) в корневой /sw.js, чтобы scope был '/'. Типы SW-окружения заданы
// локально: подмешивать webworker-lib к DOM-конфигурации проекта нельзя (конфликты).

import { pickStrategy } from './sw-strategy';
import { fetchChunked } from './sw-chunks';
import { notificationText, parsePush, type PushBody } from './push-text';

const CACHE = 'termhub-shell-v1';
const SHELL = ['./', './index.html'];

interface WaitUntilEvent {
  waitUntil(promise: Promise<unknown>): void;
}
interface PushEventLike extends WaitUntilEvent {
  data: { text(): string } | null;
}
interface NotificationEventLike extends WaitUntilEvent {
  notification: { data: unknown; close(): void };
}
interface FetchEventLike {
  request: Request;
  respondWith(response: Response | Promise<Response>): void;
}
interface MessageEventLike extends WaitUntilEvent {
  data: unknown;
  source: { url?: string } | null;
  ports: Array<{ postMessage(message: unknown): void }>;
}
interface WindowClientLike {
  url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<unknown>;
  postMessage(message: unknown): void;
}
interface SwScope {
  addEventListener(type: 'install', listener: (e: WaitUntilEvent) => void): void;
  addEventListener(type: 'activate', listener: (e: WaitUntilEvent) => void): void;
  addEventListener(type: 'push', listener: (e: PushEventLike) => void): void;
  addEventListener(type: 'notificationclick', listener: (e: NotificationEventLike) => void): void;
  addEventListener(type: 'fetch', listener: (e: FetchEventLike) => void): void;
  addEventListener(type: 'message', listener: (e: MessageEventLike) => void): void;
  location: { origin: string };
  navigator: { language: string };
  registration: {
    scope: string;
    showNotification(title: string, options: Record<string, unknown>): Promise<void>;
  };
  clients: {
    matchAll(options: { type: string; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
    openWindow(url: string): Promise<WindowClientLike | null>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
}

const sw = self as unknown as SwScope;

/** Путь пробы загрузчика relay: «этот service worker умеет собирать файлы из кусков». */
const CHUNK_PROBE = '/__sw-chunked';

// Режим раздачи кусками объявляет сам сервер (`/api/mode`, поле `chunked`): LAN-агент
// его не знает вовсе, relay включает настройкой. Спрашиваем один раз на жизнь SW;
// неудачный запрос ответом не считается — следующий файл спросит заново.
let chunkedMode: Promise<boolean> | null = null;
function isChunked(): Promise<boolean> {
  chunkedMode ??= fetchWithin(new URL('api/mode', sw.registration.scope).href, { cache: 'no-store' })
    .then((res) => (res.ok ? (res.json() as Promise<{ chunked?: unknown }>) : null))
    .then((info) => info?.chunked === true)
    .catch(() => {
      chunkedMode = null;
      return false;
    });
  return chunkedMode;
}

/** Сетевой запрос статики: в режиме кусков файл собирается из них, иначе — как обычно. */
async function fromNetwork(request: Request): Promise<Response> {
  if (await isChunked()) {
    const assembled = await fetchChunked(new URL(request.url), sw.registration.scope, (url, init) => fetch(url, init));
    if (assembled) return assembled;
  }
  return fetch(request);
}

sw.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => sw.skipWaiting()),
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => sw.clients.claim()),
  );
});

sw.addEventListener('message', (event) => {
  const message = event.data as { type?: unknown; urls?: unknown } | null;
  if (message?.type !== 'termhub-prepare-offline' || !event.ports[0]) return;
  event.waitUntil((async () => {
    try {
      if (!event.source?.url || new URL(event.source.url).origin !== sw.location.origin || !Array.isArray(message.urls) || message.urls.length > 64 || !message.urls.every((url) => typeof url === 'string')) throw new Error('shell-message');
      await warmShell(message.urls as string[]);
      event.ports[0]!.postMessage({ ok: true });
    } catch { event.ports[0]!.postMessage({ ok: false }); }
  })());
});

sw.addEventListener('fetch', (event) => {
  const { request } = event;
  // Перехватываем только GET того же origin; POST/PUT и кросс-origin (CDN и пр.)
  // отдаём браузеру напрямую — не наша зона ответственности.
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  if (url.pathname.endsWith(CHUNK_PROBE)) {
    event.respondWith(isChunked().then((ok) => new Response(ok ? 'ok' : 'no', { status: ok ? 200 : 404 })));
    return;
  }
  const strategy = pickStrategy(url, request.mode);
  // /ws/ — WebSocket-апгрейд, SW не проксирует сокеты: отдаём браузеру напрямую.
  if (strategy === 'passthrough') return;
  // /api/* — динамика: всегда в сеть, кэш не задействуем.
  if (strategy === 'network-only') {
    event.respondWith(fetch(request));
    return;
  }
  // HTML/навигация — network-first (свежий index с новыми хэш-ассетами);
  // иммутабельные ассеты — cache-first.
  event.respondWith(strategy === 'network-first' ? networkFirst(request) : cacheFirst(request));
});

// Разбор тела и текст уведомления — в `push-text.ts`: чистые функции, проверяются тестом.
sw.addEventListener('push', (event) => {
  const push = readPush(event.data);
  const { session } = push;
  const { title, body } = notificationText(push, sw.navigator.language);
  event.waitUntil(
    (async () => {
      await sw.registration.showNotification(title, {
        body,
        // icon — цветная иконка в теле уведомления; badge — МОНОХРОМНЫЙ силуэт в
        // статус-баре (Android рисует его по альфа-каналу, цвет игнорирует).
        // Только растр: SVG в уведомлениях Chrome не поддерживает.
        icon: './icon-192.png',
        badge: './badge.png',
        tag: session,
        renotify: true,
        data: { session },
      });
      // Звук уведомления задаёт система (канал уведомлений), веб его выбрать не может.
      // Поэтому, если страница ещё жива, просим её проиграть наш «звонок» — тот же,
      // что и при звонке в открытом приложении.
      const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) client.postMessage({ t: 'termhub-bell', session });
    })(),
  );
});

sw.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data as { session?: unknown } | null;
  const session = data && typeof data.session === 'string' ? data.session : '';
  // Формат — тот же, что у routes.termHash, но дословно, без импорта: sw.js — классический
  // воркер (регистрация без type: 'module'), а модуль, общий с main, rollup выносит в
  // отдельный чанк и оставляет здесь `import`, на котором SW падает (проверено сборкой).
  // Меняешь формат в routes.ts — меняй и здесь.
  const target = new URL(session ? `#/term/${encodeURIComponent(session)}` : '#/', sw.registration.scope).href;
  event.waitUntil(focusOrOpen(target));
});

/**
 * Network-first: идём в сеть, при успехе обновляем кэш свежим ответом и отдаём
 * его — так HTML/навигация всегда получают актуальный index со ссылками на новые
 * хэш-ассеты (обновление PWA без бампа версии кэша). При офлайн-ошибке — фолбэк
 * на кэш: сам ответ, иначе закэшированный app-shell (`./index.html`), чтобы SPA
 * поднялось без сети.
 */
async function networkFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetchWithin(request);
    if (response.status >= 500) {
      const cached = (await cache.match(request)) ?? (await cache.match(new URL('index.html', sw.registration.scope).href));
      if (cached) return cached;
    }
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = (await cache.match(request)) ?? (await cache.match(new URL('index.html', sw.registration.scope).href));
    if (cached) return cached;
    throw error;
  }
}

/** Потерянный TCP не должен держать offline navigation до системного таймаута. */
async function fetchWithin(input: Request | string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(input, { ...init, signal: controller.signal }),
      new Promise<Response>((_resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('shell-timeout')); }, 3500);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function shellAsset(raw: string, base: string): string {
  const url = new URL(raw, base), scope = new URL(sw.registration.scope);
  if (url.origin !== scope.origin || url.username || url.password || url.hash || !/\.(?:js|css)$/.test(url.pathname) || !(url.pathname.startsWith(new URL('assets/', scope).pathname) || url.pathname === new URL('boot.js', scope).pathname)) throw new Error('shell-asset');
  return url.href;
}

/** Только статические зависимости: PDF/Mermaid/крипта из dynamic import не нужны
 * для текстового reader. Этот модуль остаётся эксклюзивным для classic SW. */
function imports(source: string, url: string): string[] {
  const result: string[] = [];
  const pattern = new URL(url).pathname.endsWith('.css')
    ? /@import\s+(?:url\(\s*)?["']([^"']+)["']/g
    : /(?:^|[;\n])\s*(?:import|export)\s*(?:[^"'();]*?\s*from\s*)?["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) result.push(shellAsset(match[1]!, url));
  return result;
}

async function warmShell(requested: string[]): Promise<void> {
  const scope = sw.registration.scope;
  const queue = requested.map((raw) => shellAsset(raw, scope));
  const cache = await caches.open(CACHE);
  const shellUrl = new URL('index.html', scope).href;
  let response: Response;
  try {
    response = await fetchWithin(shellUrl);
    if (response.status >= 500) throw new Error('shell-network');
  } catch {
    const cached = await cache.match(shellUrl);
    if (!cached) throw new Error('shell-unavailable');
    response = cached;
  }
  if (!response.ok) throw new Error('shell-unavailable');
  const html = await response.clone().text();
  // Обычный index и relay bootIndex: последний переносит пути в data-js/data-css.
  for (const tag of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const attrs = new Map([...tag[0].matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map((m) => [m[1]!.toLowerCase(), m[2]!]));
    const src = attrs.get('src');
    if (src) queue.push(shellAsset(src, shellUrl));
    if (['stylesheet', 'modulepreload'].includes(attrs.get('rel') ?? '') && attrs.get('href')) queue.push(shellAsset(attrs.get('href')!, shellUrl));
    for (const value of [attrs.get('data-js'), attrs.get('data-css')]) for (const raw of value?.split(/\s+/).filter(Boolean) ?? []) queue.push(shellAsset(raw, shellUrl));
  }
  if (!queue.some((url) => new URL(url).pathname.includes('/assets/') && new URL(url).pathname.endsWith('.js'))) throw new Error('shell-no-entry');
  const seen = new Set<string>();
  let total = 0;
  for (let index = 0; index < queue.length; index++) {
    const url = queue[index]!;
    if (seen.has(url)) continue;
    seen.add(url);
    if (seen.size > 128) throw new Error('shell-limit');
    const asset = await cacheFirst(new Request(url));
    if (!asset.ok) throw new Error('shell-missing');
    const body = await asset.text(); total += body.length;
    if (total > 16 * 1024 * 1024 || /^\s*<!doctype html/i.test(body)) throw new Error('shell-invalid');
    queue.push(...imports(body, url));
  }
  // Корневой URL отдаёт тот же подготовленный index даже после первого посещения,
  // когда главный документ ещё не проходил через fetch-handler этого worker.
  await cache.put(scope, response.clone());
  await cache.put(shellUrl, response);
}

/**
 * Cache-first: отдаём из precache/runtime-кэша, иначе идём в сеть и кэшируем
 * успешный ответ. Для иммутабельных ассетов (хэш-имена vite) залипания нет:
 * новый ассет = новое имя файла = новый ключ кэша.
 */
async function cacheFirst(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fromNetwork(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** Достаёт имя сессии из JSON-пейлоада `{session}`. */
function readPush(data: { text(): string } | null): PushBody {
  if (!data) return { session: 'TermHub', task: '' };
  try {
    return parsePush(JSON.parse(data.text()));
  } catch {
    return { session: 'TermHub', task: '' };
  }
}

/** Фокусирует уже открытую вкладку TermHub и ведёт её на нужный терминал; иначе открывает новую. */
async function focusOrOpen(url: string): Promise<void> {
  const clients = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const client = clients[0];
  if (client) {
    await client.focus();
    await client.navigate(url).catch(() => undefined);
    return;
  }
  await sw.clients.openWindow(url);
}

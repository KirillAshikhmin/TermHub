// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

type Listener = (event: any) => void;
const origin = 'https://host.test';
let handlers: Map<string, Listener>;
let stored: Map<string, Response>;
let network: Mock<(value: Request | URL | string) => Promise<Response>>;
const urlOf = (value: Request | URL | string): string => typeof value === 'string' ? new URL(value, origin + '/').href : value instanceof URL ? value.href : value.url;

beforeEach(async () => {
  vi.resetModules();
  handlers = new Map(); stored = new Map();
  const cache = {
    async match(value: Request | string) { return stored.get(urlOf(value))?.clone(); },
    async put(value: Request | string, response: Response) { stored.set(urlOf(value), response.clone()); },
    async addAll(values: string[]) { for (const value of values) stored.set(urlOf(value), await network(new Request(urlOf(value)))); },
  };
  network = vi.fn(async (value: Request | URL | string) => {
    const path = new URL(urlOf(value)).pathname;
    if (path === '/api/mode') return Response.json({ mode: 'lan' });
    if (path === '/' || path === '/index.html') return new Response('<html><script type="module" src="./assets/main-A.js"></script><link rel="stylesheet" href="./assets/main-A.css"></html>');
    if (path === '/assets/main-A.js') return new Response('import{a}from"./shared-B.js"; import("./huge-pdf.js"); console.log(a);');
    if (path === '/assets/shared-B.js') return new Response('export const a=1;');
    if (path === '/assets/main-A.css') return new Response('body{color:white}');
    if (path === '/boot.js') return new Response('console.log("boot");');
    throw new Error('unexpected request: ' + path);
  });
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('caches', { open: async () => cache, keys: async () => ['termhub-shell-v1'], delete: async () => true });
  vi.stubGlobal('self', {
    addEventListener(type: string, fn: Listener) { handlers.set(type, fn); },
    location: { origin }, navigator: { language: 'en' }, registration: { scope: origin + '/', showNotification: async () => {} },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => null }, skipWaiting: async () => {},
  });
  await import('../src/sw');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function warm(urls: string[] = []): Promise<unknown> {
  let work: Promise<unknown> = Promise.resolve(), result: unknown;
  handlers.get('message')?.({
    data: { type: 'termhub-prepare-offline', urls },
    source: { url: origin + '/#/offline' },
    ports: [{ postMessage(value: unknown) { result = value; } }],
    waitUntil(promise: Promise<unknown>) { work = promise; },
  });
  await work; return result;
}

async function navigation(path = '/'): Promise<Response | undefined> {
  let result: Response | Promise<Response> | undefined;
  handlers.get('fetch')!({ request: { url: origin + path, method: 'GET', mode: 'navigate' }, respondWith(value: Response | Promise<Response>) { result = value; } });
  return result;
}

describe('shell первого посещения', () => {
  it('подтверждает готовность только после HTML, JS, CSS и статических импортов', async () => {
    expect(await warm()).toEqual({ ok: true });
    expect([...stored.keys()].map((url) => new URL(url).pathname).sort()).toEqual(['/', '/assets/main-A.css', '/assets/main-A.js', '/assets/shared-B.js', '/index.html']);
    network.mockRejectedValue(new Error('offline'));
    expect(await (await navigation('/'))?.text()).toContain('main-A.js');
    let asset: Promise<Response> | undefined;
    handlers.get('fetch')!({ request: new Request(origin + '/assets/shared-B.js'), respondWith(value: Promise<Response>) { asset = value; } });
    expect(await (await asset)?.text()).toBe('export const a=1;');
  });

  it('понимает relay HTML с boot.js data-js/data-css без module/link', async () => {
    network.mockImplementation(async (value) => {
      const path = new URL(urlOf(value)).pathname;
      if (path === '/api/mode') return Response.json({ mode: 'relay' });
      if (path === '/' || path === '/index.html') return new Response('<script src="./boot.js?v=1" data-js="./assets/main-A.js" data-css="./assets/main-A.css"></script>');
      return new Response('/* asset */');
    });
    expect(await warm()).toEqual({ ok: true });
    expect(stored.has(origin + '/boot.js?v=1')).toBe(true);
    expect(stored.has(origin + '/assets/main-A.js')).toBe(true);
    expect(stored.has(origin + '/assets/main-A.css')).toBe(true);
  });

  it('не кэширует API/relay даже по сообщению клиента', async () => {
    expect(await warm([origin + '/api/feed', origin + '/relay/down', 'https://foreign.test/assets/a.js'])).toEqual({ ok: false });
    expect(stored.has(origin + '/api/feed')).toBe(false);
    expect(stored.has(origin + '/relay/down')).toBe(false);
  });

  it('не подтверждает готовность, если одного обязательного чанка нет', async () => {
    network.mockImplementation(async (value) => {
      const path = new URL(urlOf(value)).pathname;
      if (path === '/api/mode') return Response.json({ mode: 'lan' });
      if (path === '/' || path === '/index.html') return new Response('<script src="./assets/missing.js"></script>');
      return new Response('not found', { status: 404 });
    });
    expect(await warm()).toEqual({ ok: false });
  });

  it('неудачное обновление shell оставляет предыдущую рабочую HTML-копию', async () => {
    await warm();
    network.mockImplementation(async (value) => {
      const path = new URL(urlOf(value)).pathname;
      if (path === '/' || path === '/index.html') return new Response('<script src="./assets/missing.js"></script>');
      return new Response('not found', { status: 404 });
    });
    expect(await warm()).toEqual({ ok: false });
    expect(await stored.get(origin + '/index.html')?.clone().text()).toContain('main-A.js');
  });

  it('при 502/503 отдаёт сохранённый shell, не заменяя его ошибкой', async () => {
    await warm();
    network.mockResolvedValue(new Response('bad gateway', { status: 502 }));
    expect(await (await navigation())?.text()).toContain('main-A.js');
    expect(await stored.get(origin + '/')?.text()).toContain('main-A.js');
  });

  it('зависшая сеть не блокирует офлайн-навигацию дольше ограниченного ожидания', async () => {
    await warm();
    vi.useFakeTimers();
    network.mockImplementation(() => new Promise<Response>(() => {}));
    const response = navigation();
    await vi.advanceTimersByTimeAsync(4000);
    expect(await (await response)?.text()).toContain('main-A.js');
  });
});

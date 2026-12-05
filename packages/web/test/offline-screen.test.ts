// @vitest-environment happy-dom
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { mountOffline, prepareOfflineShell } from '../src/offline';
import { OfflineStore, type OfflineScope } from '../src/offline-store';
import { t } from '../src/i18n';
import { renderMarkdown } from '../src/markdown';

const highlight = vi.hoisted(() => ({ loads: 0, lookups: 0 }));
vi.mock('../src/highlight', () => { highlight.loads++; return { default: { getLanguage: () => { highlight.lookups++; return false; } } }; });

const scope: OfflineScope = { origin: 'https://relay.test', storageKey: 'relay:agent:client', access: 'owner' };
let host: HTMLElement;
let store: OfflineStore;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement('main'); document.body.append(host);
  store = new OfflineStore({ indexedDB: new IDBFactory() });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

async function save(text: string, session = 'work'): Promise<void> {
  const lease = await store.registerScope(scope);
  await store.save(lease, {
    session, title: session, sourceLabel: 'My laptop',
    entries: [{ id: 'one', at: 10, kind: 'agent', text }, { id: 'two', at: 11, kind: 'human', text: 'Find this needle' }],
    window: { bof: false, eof: true, complete: true, skipped: 2 },
  });
}

describe('автономное чтение копии', () => {
  it('без сети показывает источник, границы, безопасный Markdown и локальный поиск', async () => {
    await save('**Saved** <img src="https://leak.test/x" onerror="alert(1)"> [bad](javascript:alert(1))\n\n```js\nconsole.log(1)\n```\n\n> ```js\n> console.log(2)\n> ```\n\n- Code:\n\n  ```ts\n  const n = 3;\n  ```');
    const fetch = vi.fn(() => Promise.reject(new Error('offline'))); vi.stubGlobal('fetch', fetch);
    const off = mountOffline(host, { store });
    await vi.waitFor(() => expect(host.querySelector('[data-offline-open]')).not.toBeNull());
    expect(host.textContent).toContain('My laptop');
    expect(host.textContent).toContain('https://relay.test');
    (host.querySelector('[data-offline-open]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(host.querySelectorAll('.th-offline__entry')).toHaveLength(2));
    expect(host.querySelector('.th-offline__text strong')?.textContent).toBe('Saved');
    expect(host.querySelector('img,iframe,script,video,audio')).toBeNull();
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(host.textContent).toContain(t('offline.window'));
    expect(host.textContent).toContain(t('offline.startMissing'));
    const search = host.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = 'needle'; search.dispatchEvent(new Event('input'));
    expect(host.querySelectorAll('.th-offline__entry')).toHaveLength(1);
    expect(host.querySelector('.th-offline__entry')?.textContent).toContain('Find this needle');
    expect(fetch).not.toHaveBeenCalled();
    await tick();
    expect(highlight.loads).toBe(0);
    off();
  });

  it('удаляет выбранную копию и очищает остальные после явного второго нажатия', async () => {
    await save('one'); await save('two', 'other');
    const off = mountOffline(host, { store });
    await vi.waitFor(() => expect(host.querySelectorAll('[data-offline-remove]')).toHaveLength(2));
    (host.querySelector('[data-offline-remove]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(host.querySelectorAll('[data-offline-open]')).toHaveLength(1));
    (host.querySelector('[data-offline-clear]') as HTMLButtonElement).click();
    expect(await store.list()).toHaveLength(1);
    (host.querySelector('[data-offline-clear]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(host.textContent).toContain(t('offline.empty')));
    expect(await store.list()).toEqual([]);
    off();
  });

  it('при переданном гостевом scope не перечисляет чужие локальные копии', async () => {
    await save('secret');
    const off = mountOffline(host, { store, scope: { ...scope, storageKey: 'different-client', access: { session: 'shared', write: false, files: false } } });
    await vi.waitFor(() => expect(host.textContent).toContain(t('offline.empty')));
    expect(host.textContent).not.toContain('My laptop');
    off();
  });

  it('не перерисовывает другой экран после teardown во время чтения IndexedDB', async () => {
    await save('late');
    const off = mountOffline(host, { store });
    off(); host.textContent = 'next screen';
    await tick(); await tick();
    expect(host.textContent).toBe('next screen');
  });

  it('отключение подсветки для вложенного offline Markdown не меняет последующий обычный render', async () => {
    const before = highlight.lookups;
    host.append(renderMarkdown('> ```js\n> const first = 1;\n> ```', { highlight: false }));
    await tick(); expect(highlight.lookups).toBe(before);
    expect(host.querySelector('code')?.className).toContain('language-js');
    host.append(renderMarkdown('```js\nconst second = 2;\n```'));
    await vi.waitFor(() => expect(highlight.lookups).toBe(before + 1));
  });
});

describe('готовность к запуску без сети', () => {
  it('на обычном HTTP сообщает unavailable, даже если копия уже сохранена', async () => {
    vi.stubGlobal('isSecureContext', false);
    expect(await prepareOfflineShell()).toBe('unavailable');
  });

  it('первое посещение без controller прогревает assets через активный SW и ждёт ack', async () => {
    vi.stubGlobal('isSecureContext', true);
    document.head.innerHTML = '<script type="application/json" src="./boot.js?v=1" data-js="./assets/main.js" data-css="./assets/main.css"></script>';
    const sent: unknown[] = [];
    const active = { postMessage(message: unknown, ports: MessagePort[]) { sent.push(message); ports[0]!.postMessage({ ok: true }); } };
    const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: null, ready: Promise.resolve({ active }) } });
    try {
      expect(await prepareOfflineShell()).toBe('ready');
      expect(sent).toHaveLength(1);
      const message = sent[0] as { urls: string[] };
      expect(message.urls.some((url) => url.endsWith('/assets/main.js'))).toBe(true);
      expect(message.urls.some((url) => url.endsWith('/assets/main.css'))).toBe(true);
      expect(message.urls.some((url) => url.endsWith('/boot.js?v=1'))).toBe(true);
    } finally {
      if (original) Object.defineProperty(navigator, 'serviceWorker', original);
      else Reflect.deleteProperty(navigator, 'serviceWorker');
      document.head.replaceChildren();
    }
  });
});

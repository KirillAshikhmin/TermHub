import './offline.css';

import { getLang, t } from './i18n';
import { renderMarkdown } from './markdown';
import { offlineStore, type OfflineScope, type OfflineSnapshot, type OfflineStore } from './offline-store';

interface OfflineOptions { store?: OfflineStore; scope?: OfflineScope }
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (text: string, run: () => void): HTMLButtonElement => {
  const node = el('button', 'th-offline__button', text);
  node.type = 'button'; node.addEventListener('click', run); return node;
};
const date = (at: number): string => new Date(at).toLocaleString(getLang());

/** Самостоятельный экран: ни Transport, ни live/файловых/виджетных компонентов. */
export function mountOffline(root: HTMLElement, options: OfflineOptions = {}): () => void {
  const store = options.store ?? offlineStore;
  let disposed = false, revision = 0, clearArmed = false;
  const shell = el('section', 'th-offline');
  const header = el('header', 'th-offline__header');
  const back = el('a', 'th-offline__button', t('offline.backToApp')); back.href = '#/';
  header.append(back, el('h1', '', t('offline.title')));
  const notice = el('p', 'th-offline__notice', t('offline.deviceOnly'));
  const content = el('div', 'th-offline__content');
  const status = el('p', 'th-offline__status'); status.setAttribute('role', 'status');
  shell.append(header, notice, status, content); root.replaceChildren(shell);

  const fail = (): void => { if (!disposed) { status.textContent = t('offline.error'); status.setAttribute('role', 'alert'); } };
  const metadata = (snapshot: OfflineSnapshot): HTMLElement => {
    const box = el('div', 'th-offline__meta');
    box.append(el('p', '', t('offline.source', { name: snapshot.sourceLabel, origin: snapshot.scope.origin })));
    box.append(el('p', 'th-offline__identity', t('offline.identity', { identity: snapshot.scope.storageKey })));
    box.append(el('p', '', t('offline.savedAt', { time: date(snapshot.savedAt) })));
    box.append(el('p', 'th-offline__coverage', t(`offline.${snapshot.coverage}`)));
    return box;
  };
  const remove = async (id: string): Promise<void> => {
    try { await store.remove(id); if (!disposed) await list(); } catch { fail(); }
  };
  const show = async (id: string): Promise<void> => {
    const version = ++revision;
    status.textContent = t('offline.loading');
    try {
      const snapshot = await store.read(id, options.scope);
      if (disposed || version !== revision) return;
      if (!snapshot) { await list(); return; }
      status.textContent = '';
      content.replaceChildren();
      const toolbar = el('div', 'th-offline__toolbar');
      toolbar.append(button(t('offline.back'), () => void list()), button(t('offline.remove'), () => void remove(id)));
      const title = el('h2', '', snapshot.title);
      const bounds = el('div', 'th-offline__bounds');
      if (!snapshot.window.bof) bounds.append(el('p', '', t('offline.startMissing')));
      if (!snapshot.window.eof) bounds.append(el('p', '', t('offline.endMissing')));
      if (snapshot.window.skipped) bounds.append(el('p', '', t('offline.skipped', { n: snapshot.window.skipped })));
      bounds.append(el('p', '', t('offline.filesNotSaved')));
      const search = el('input', 'th-offline__search'); search.type = 'search';
      search.placeholder = t('offline.search'); search.setAttribute('aria-label', t('offline.search'));
      const entries = el('div', 'th-offline__entries'); entries.setAttribute('role', 'list');
      const render = (): void => {
        const query = search.value.trim().toLocaleLowerCase();
        const found = snapshot.entries.filter((entry) => !query || [entry.text, entry.desc, entry.tool].some((value) => value?.toLocaleLowerCase().includes(query)));
        entries.replaceChildren();
        for (const entry of found) {
          const row = el('article', 'th-offline__entry'); row.dataset.kind = entry.kind; row.setAttribute('role', 'listitem');
          const heading = el('header', 'th-offline__entryhead');
          heading.append(el('strong', '', entry.tool || t(`feed.kind.${entry.kind}`)));
          if (entry.at) { const at = el('time', '', date(entry.at)); at.dateTime = new Date(entry.at).toISOString(); heading.append(at); }
          const body = el('div', 'th-offline__text');
          // DOM без HTML/картинок и без ленивой загрузки подсветки кода.
          body.append(renderMarkdown(entry.text, { highlight: false }));
          if (entry.desc) body.append(el('p', '', entry.desc));
          if (entry.note && !entry.text) body.append(el('p', '', t(`feed.note.${entry.note}`, { name: '', from: '' })));
          if (entry.truncated) body.append(el('p', 'th-offline__bounds', t('feed.truncated')));
          row.append(heading, body); entries.append(row);
        }
        if (!found.length) entries.append(el('p', '', t('offline.noMatches')));
      };
      search.addEventListener('input', render);
      content.append(toolbar, title, metadata(snapshot), bounds, search, entries); render();
    } catch { if (version === revision) fail(); }
  };
  const list = async (): Promise<void> => {
    const version = ++revision; clearArmed = false;
    status.textContent = t('offline.loading'); status.setAttribute('role', 'status');
    try {
      const snapshots = await store.list(options.scope);
      if (disposed || version !== revision) return;
      content.replaceChildren(); status.textContent = '';
      if (!snapshots.length) { content.append(el('p', '', t('offline.empty'))); return; }
      const clear = button(t('offline.clear'), () => {
        if (!clearArmed) { clearArmed = true; clear.textContent = t('offline.clearConfirm'); return; }
        clear.disabled = true;
        const action = options.scope
          ? Promise.all(snapshots.map((snapshot) => store.remove(snapshot.id)))
          : store.clear();
        void action.then(() => { if (!disposed) return list(); }).catch(fail);
      });
      clear.dataset.offlineClear = '';
      const toolbar = el('div', 'th-offline__toolbar'); toolbar.append(clear); content.append(toolbar);
      const cards = el('div', 'th-offline__cards');
      for (const snapshot of snapshots) {
        const card = el('article', 'th-offline__card');
        const open = button(snapshot.title, () => void show(snapshot.id)); open.classList.add('th-offline__open'); open.dataset.offlineOpen = snapshot.id;
        const del = button(t('offline.remove'), () => void remove(snapshot.id)); del.dataset.offlineRemove = snapshot.id;
        card.append(open, metadata(snapshot), del); cards.append(card);
      }
      content.append(cards);
    } catch { if (version === revision) fail(); }
  };
  void list();
  return () => { disposed = true; revision++; };
}

export type OfflineShellStatus = 'ready' | 'unavailable' | 'failed';

/** Готовность подтверждает SW после прогрева shell и его статических JS/CSS зависимостей.
 * Работает и при первом, ещё неконтролируемом посещении: обращаемся к active worker. */
export async function prepareOfflineShell(): Promise<OfflineShellStatus> {
  if (!globalThis.isSecureContext || !('serviceWorker' in navigator) || typeof MessageChannel === 'undefined') return 'unavailable';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let channel: MessageChannel | undefined;
  let finished = false;
  try {
    const work = (async (): Promise<OfflineShellStatus> => {
      const registration = await navigator.serviceWorker.ready;
      if (finished) return 'failed';
      const worker = registration.active ?? navigator.serviceWorker.controller;
      if (!worker) return 'failed';
      const urls = new Set<string>();
      const add = (raw: string): void => {
        const url = new URL(raw, document.baseURI);
        if (url.origin === location.origin && /\.(?:js|css)$/.test(url.pathname)) urls.add(url.href);
      };
      for (const script of document.querySelectorAll<HTMLScriptElement>('script[src]')) {
        add(script.src);
        for (const raw of `${script.dataset.js ?? ''} ${script.dataset.css ?? ''}`.split(/\s+/).filter(Boolean)) add(raw);
      }
      for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) add(link.href);
      channel = new MessageChannel();
      const response = new Promise<OfflineShellStatus>((resolve) => {
        channel!.port1.onmessage = (event: MessageEvent<unknown>) => {
          const data = event.data as { ok?: unknown } | null;
          resolve(data?.ok === true ? 'ready' : 'failed');
        };
        worker.postMessage({ type: 'termhub-prepare-offline', urls: [...urls] }, [channel!.port2]);
      });
      return response;
    })();
    return await Promise.race([work, new Promise<OfflineShellStatus>((resolve) => { timer = setTimeout(() => resolve('failed'), 20000); })]);
  } catch { return 'failed'; }
  finally { finished = true; clearTimeout(timer); channel?.port1.close(); channel?.port2.close(); }
}

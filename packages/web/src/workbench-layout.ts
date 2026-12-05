import { AUTOSAVE_LIMIT } from '@termhub/protocol/workbench';
import type { WorkbenchView, WorkspaceRestore } from '@termhub/protocol/workbench';
import type { Transport } from './transport';
import { offlineScopeKey, type OfflineScope } from './offline-store';
import { sfeedHash, sfilesHash, splitHash, srepoHash, termHash } from './routes';

export interface RestoredLayout {
  mode: 'single' | 'split'; order: string[]; panes: string[]; active: string;
  views: Record<string, WorkbenchView>;
  orderActive?: boolean;
}
const PREFIX = 'termhub.workbenchLayout.';
const MAX_SOURCES = 20;
const MAX_ENTRIES = AUTOSAVE_LIMIT;
const VIEWS = new Set(['chat', 'term', 'files', 'repo']);
const volatile = new Map<string, RestoredLayout>();
function name(value: unknown): value is string { return typeof value === 'string' && !!value && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value); }
function key(transport: Transport): string | undefined {
  if (transport.clientScope || (transport.mode === 'relay' && (!transport.storageKey || transport.clientScopeConfirmed !== true))) return undefined;
  try { return PREFIX + offlineScopeKey({ origin: location.origin, storageKey: transport.storageKey ?? `lan:${location.origin}`, access: 'owner' }); }
  catch { return undefined; }
}
export function purgeRestoredLayout(source: Pick<OfflineScope, 'origin' | 'storageKey'>): void {
  try {
    const storage = PREFIX + offlineScopeKey({ ...source, access: 'owner' });
    volatile.delete(storage);
    localStorage.removeItem(storage);
  } catch { /* Хранилище могло быть отключено браузером. */ }
}
export function restoredViewHash(session: string, view: WorkbenchView = 'term'): string {
  if (view === 'chat') return sfeedHash(session);
  if (view === 'files') return sfilesHash(session, '');
  if (view === 'repo') return srepoHash(session, '');
  return termHash(session);
}

/** Вызывается только по явному Open после успешного owner-only restore RPC. */
export function applyRestoredWorkspace(restore: WorkspaceRestore, transport: Transport, options: { preservePaneOrder?: boolean } = {}): void {
  const source = key(transport);
  if (!source || !restore?.layout || !Array.isArray(restore.entries) || !Array.isArray(restore.layout.order)) return;
  const successful = new Map(restore.entries.filter((e) => e.status !== 'failed' && name(e.session)).map((e) => [e.entryId, e.session!]));
  const byId = new Map<string, string>();
  const order: string[] = [];
  const views: RestoredLayout['views'] = {};
  for (const id of restore.layout.order.slice(0, MAX_ENTRIES)) {
    const session = Object.hasOwn(restore.mapping ?? {}, id) ? restore.mapping[id] : undefined;
    if (!name(session) || successful.get(id) !== session) continue;
    byId.set(id, session);
    if (order.includes(session)) continue;
    order.push(session);
    const view = restore.layout.views?.[id];
    Object.defineProperty(views, session, { value: VIEWS.has(view) ? view : 'term', enumerable: true, writable: true });
  }
  if (!order.length) return;
  const selected = new Set((restore.layout.panes ?? restore.layout.order.slice(0, 4)).map((id) => byId.get(id)));
  let panes = (options.preservePaneOrder ? [...selected].filter((n): n is string => !!n) : order.filter((session) => selected.has(session))).slice(0, 4);
  if (!panes.length) panes = order.slice(0, 4);
  let active = byId.get(restore.layout.active) ?? order[0];
  const mode = restore.layout.mode === 'split' && panes.length > 1 ? 'split' : 'single';
  if (mode === 'split' && !panes.includes(active)) active = panes[0];
  const layout: RestoredLayout = { mode, order, panes, active, views, orderActive: true };
  store(source, layout);
  location.hash = mode === 'split' ? splitHash(panes) : restoredViewHash(active, views[active]);
}

function store(source: string, layout: RestoredLayout): void {
  try {
    localStorage.removeItem(source);
    localStorage.setItem(source, JSON.stringify({ version: 1, layout }));
    volatile.delete(source);
    const keys = Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_SOURCES))) if (old !== source) localStorage.removeItem(old);
  } catch {
    volatile.delete(source); volatile.set(source, layout);
    while (volatile.size > MAX_SOURCES) volatile.delete(volatile.keys().next().value!);
  }
}

function parse(value: unknown): RestoredLayout | undefined {
  const raw = value as { version?: unknown; layout?: RestoredLayout } | null;
  const l = raw?.layout;
  if (raw?.version !== 1 || !l || (l.mode !== 'single' && l.mode !== 'split') || !Array.isArray(l.order) || !l.order.length || l.order.length > MAX_ENTRIES || !l.order.every(name) || new Set(l.order).size !== l.order.length || !l.order.includes(l.active) || !Array.isArray(l.panes) || !l.panes.length || l.panes.length > 4 || !l.panes.every((n) => l.order.includes(n)) || new Set(l.panes).size !== l.panes.length || !l.views || typeof l.views !== 'object' || l.order.some((n) => !Object.hasOwn(l.views, n) || !VIEWS.has(l.views[n]))) return undefined;
  if (l.orderActive !== undefined && typeof l.orderActive !== 'boolean') return undefined;
  return { mode: l.mode, order: [...l.order], panes: [...l.panes], active: l.active, views: Object.fromEntries(l.order.map((n) => [n, l.views[n]])), orderActive: l.orderActive !== false };
}

/** Неизвестный/гостевой источник никогда не читает сохранённый owner-layout. */
export function readRestoredLayout(transport: Transport, sessionNames?: readonly string[]): RestoredLayout | undefined {
  const source = key(transport);
  if (!source) return undefined;
  let layout: RestoredLayout | undefined;
  try {
    const raw = localStorage.getItem(source);
    layout = raw ? parse(JSON.parse(raw)) : volatile.get(source);
  } catch { layout = volatile.get(source); }
  if (!layout) return undefined;
  if (sessionNames === undefined) return structuredClone(layout);
  const order = layout.order.filter((name) => sessionNames.includes(name));
  if (!order.length) return undefined;
  const panes = layout.panes.filter((name) => order.includes(name));
  return { ...layout, order, panes: panes.length ? panes : order.slice(0, 4), active: order.includes(layout.active) ? layout.active : order[0], views: Object.fromEntries(order.map((name) => [name, layout!.views[name]])) };
}

export function readRestoredOrder(transport: Transport): string[] | undefined {
  const layout = readRestoredLayout(transport);
  return layout?.orderActive !== false ? layout?.order : undefined;
}
/** Явный выбор сортировки отменяет только порядок, оставляя виды и split-настройки. */
export function clearRestoredOrder(transport: Transport): void {
  const source = key(transport);
  const layout = readRestoredLayout(transport);
  if (source && layout) store(source, { ...layout, orderActive: false });
}

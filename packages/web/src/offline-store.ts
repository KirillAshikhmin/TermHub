import type { FeedEntry } from './api';

/** Только подтверждённые права: null до первого list не означает owner. */
export interface OfflineScope {
  origin: string;
  storageKey: string;
  access: 'owner' | { session: string; write: boolean; files: boolean };
}

export interface OfflineLease {
  scope: OfflineScope;
  sourceKey: string;
  scopeKey: string;
  generation: string;
}

export type OfflineEntry = Pick<FeedEntry, 'id' | 'at' | 'kind' | 'text' | 'tool' | 'note' | 'desc' | 'truncated'>;
export interface OfflineWindow { bof: boolean; eof: boolean; complete: boolean; skipped: number }
export interface OfflineSaveInput {
  session: string;
  title: string;
  sourceLabel: string;
  /** FeedHandle.entries(), без optimistic/local сообщений и подробностей вложений. */
  entries: readonly FeedEntry[];
  window: OfflineWindow;
}
export interface OfflineSnapshot {
  version: 1;
  id: string;
  scope: OfflineScope;
  sourceKey: string;
  scopeKey: string;
  generation: string;
  session: string;
  title: string;
  sourceLabel: string;
  savedAt: number;
  entries: OfflineEntry[];
  window: OfflineWindow;
  coverage: 'full' | 'window';
  bytes: number;
}

export type OfflineErrorCode = 'unavailable' | 'quota' | 'limit' | 'stale-scope' | 'forbidden' | 'invalid';
export class OfflineStorageError extends Error {
  constructor(readonly code: OfflineErrorCode) { super(`offline-${code}`); this.name = 'OfflineStorageError'; }
}

interface Source extends OfflineLease { id: string; active: boolean }
interface Limits { maxSnapshots: number; maxSnapshotBytes: number; maxTotalBytes: number; maxEntries: number }
interface StoreOptions { indexedDB?: IDBFactory; databaseName?: string; limits?: Partial<Limits> }
const DEFAULT_LIMITS: Limits = { maxSnapshots: 64, maxSnapshotBytes: 2 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024, maxEntries: 5000 };
const KINDS = new Set(['human', 'agent', 'thinking', 'tool', 'note']);
const NOTES = new Set(['compacted', 'interrupted', 'error', 'chain', 'agent-start', 'agent-done', 'agent-message']);
const bytes = (value: string): number => new TextEncoder().encode(value).length;

function text(value: unknown, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value) || value.length > max || value.includes('\0')) throw new OfflineStorageError('invalid');
  return value;
}

export function normalizeOfflineScope(scope: OfflineScope): OfflineScope {
  if (!scope || typeof scope !== 'object') throw new OfflineStorageError('invalid');
  let origin: string;
  try {
    const url = new URL(scope.origin);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error();
    origin = url.origin;
  } catch { throw new OfflineStorageError('invalid'); }
  const storageKey = text(scope.storageKey, 2048);
  if (scope.access === 'owner') return { origin, storageKey, access: 'owner' };
  const access = scope.access;
  if (!access || typeof access !== 'object' || typeof access.write !== 'boolean' || typeof access.files !== 'boolean') throw new OfflineStorageError('invalid');
  return { origin, storageKey, access: { session: text(access.session, 256), write: access.write, files: access.files } };
}

export function offlineSourceKey(scope: Pick<OfflineScope, 'origin' | 'storageKey'>): string {
  const normalized = normalizeOfflineScope({ ...scope, access: 'owner' });
  return JSON.stringify([normalized.origin, normalized.storageKey]);
}

export function offlineScopeKey(scope: OfflineScope): string {
  const s = normalizeOfflineScope(scope);
  return JSON.stringify([s.origin, s.storageKey, s.access === 'owner' ? 'owner' : [s.access.session, s.access.write, s.access.files]]);
}

function generation(): string {
  try { if (typeof crypto.randomUUID === 'function') return crypto.randomUUID(); } catch { /* HTTP LAN. */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function storageError(error: unknown): OfflineStorageError {
  if (error instanceof OfflineStorageError) return error;
  return new OfflineStorageError(error && typeof error === 'object' && 'name' in error && error.name === 'QuotaExceededError' ? 'quota' : 'unavailable');
}

const request = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function snapshotEntries(entries: readonly FeedEntry[], maxEntries: number): OfflineEntry[] {
  if (!Array.isArray(entries) || entries.length > maxEntries) throw new OfflineStorageError('limit');
  const out: OfflineEntry[] = [];
  for (const raw of entries) {
    const item = raw as FeedEntry & { local?: unknown; pending?: unknown };
    if (item?.local === true || item?.pending === true) continue;
    if (!item || !KINDS.has(item.kind) || !Number.isFinite(item.at) || item.at < 0) throw new OfflineStorageError('invalid');
    const entry: OfflineEntry = { id: text(item.id, 2048), at: item.at, kind: item.kind, text: text(item.text, 2 * 1024 * 1024, true) };
    if (typeof item.tool === 'string') entry.tool = text(item.tool, 1024, true);
    if (typeof item.desc === 'string') entry.desc = text(item.desc, 65536, true);
    if (item.note && NOTES.has(item.note)) entry.note = item.note;
    if (item.truncated === true) entry.truncated = true;
    out.push(entry);
  }
  return out;
}

/** Все изменения копий и поколений — одной транзакцией, в том числе между вкладками. */
export class OfflineStore {
  private db: Promise<IDBDatabase> | null = null;
  private readonly limits: Limits;
  constructor(private readonly options: StoreOptions = {}) { this.limits = { ...DEFAULT_LIMITS, ...options.limits }; }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = new Promise<IDBDatabase>((resolve, reject) => {
        const factory = this.options.indexedDB ?? globalThis.indexedDB;
        if (!factory) { reject(new OfflineStorageError('unavailable')); return; }
        const req = factory.open(this.options.databaseName ?? 'termhub-offline-v1', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('sources', { keyPath: 'id' });
          req.result.createObjectStore('snapshots', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); this.db = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new OfflineStorageError('unavailable'));
      }).catch((error: unknown) => { this.db = null; throw storageError(error); });
    }
    return this.db;
  }

  private async transaction<T>(mode: IDBTransactionMode, run: (sources: IDBObjectStore, snapshots: IDBObjectStore) => Promise<T>): Promise<T> {
    try {
      const db = await this.open();
      const tx = db.transaction(['sources', 'snapshots'], mode);
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new OfflineStorageError('unavailable'));
        tx.onerror = () => { /* onabort сообщает исход всей транзакции. */ };
      });
      // Обработчик ставится до первого await, чтобы abort не стал unhandled rejection.
      void done.catch(() => {});
      try {
        const result = await run(tx.objectStore('sources'), tx.objectStore('snapshots'));
        await done;
        return result;
      } catch (error) {
        try { tx.abort(); } catch { /* Уже завершена. */ }
        await done.catch(() => {});
        throw error;
      }
    } catch (error) { throw storageError(error); }
  }

  async registerScope(raw: OfflineScope): Promise<OfflineLease> {
    const scope = normalizeOfflineScope(raw);
    const sourceKey = offlineSourceKey(scope), scopeKey = offlineScopeKey(scope);
    return this.transaction('readwrite', async (sources, snapshots) => {
      const previous = await request<Source | undefined>(sources.get(sourceKey));
      if (previous?.active && previous.scopeKey === scopeKey) return { scope, sourceKey, scopeKey, generation: previous.generation };
      const saved = await request<OfflineSnapshot[]>(snapshots.getAll());
      for (const item of saved) if (item.sourceKey === sourceKey) snapshots.delete(item.id);
      const lease: OfflineLease = { scope, sourceKey, scopeKey, generation: generation() };
      sources.put({ ...lease, id: sourceKey, active: true } satisfies Source);
      return lease;
    });
  }

  async save(lease: OfflineLease, input: OfflineSaveInput): Promise<OfflineSnapshot> {
    const scope = normalizeOfflineScope(lease.scope);
    const session = text(input.session, 256);
    if (scope.access !== 'owner' && scope.access.session !== session) throw new OfflineStorageError('forbidden');
    const { window } = input;
    if (!window || typeof window.bof !== 'boolean' || typeof window.eof !== 'boolean' || typeof window.complete !== 'boolean' || !Number.isSafeInteger(window.skipped) || window.skipped < 0) throw new OfflineStorageError('invalid');
    const entries = snapshotEntries(input.entries, this.limits.maxEntries);
    const scopeKey = offlineScopeKey(scope), sourceKey = offlineSourceKey(scope);
    const result: OfflineSnapshot = {
      version: 1, id: JSON.stringify([scopeKey, session]), scope, sourceKey, scopeKey, generation: lease.generation,
      session, title: text(input.title, 512), sourceLabel: text(input.sourceLabel, 512), savedAt: Date.now(), entries,
      window: { bof: window.bof, eof: window.eof, complete: window.complete, skipped: window.skipped },
      coverage: window.bof && window.eof && window.complete && window.skipped === 0 && !entries.some((e) => e.truncated) ? 'full' : 'window',
      bytes: 0,
    };
    result.bytes = bytes(JSON.stringify(result)) + 16;
    if (result.bytes > this.limits.maxSnapshotBytes) throw new OfflineStorageError('limit');
    return this.transaction('readwrite', async (sources, snapshots) => {
      const current = await request<Source | undefined>(sources.get(sourceKey));
      if (!current?.active || current.generation !== lease.generation || current.scopeKey !== scopeKey || lease.sourceKey !== sourceKey || lease.scopeKey !== scopeKey) throw new OfflineStorageError('stale-scope');
      const saved = await request<OfflineSnapshot[]>(snapshots.getAll());
      const others = saved.filter((s) => s.id !== result.id);
      if (others.length + 1 > this.limits.maxSnapshots || others.reduce((n, item) => n + item.bytes, result.bytes) > this.limits.maxTotalBytes) throw new OfflineStorageError('limit');
      snapshots.put(result);
      return result;
    });
  }

  /** Без scope — библиотека явно сохранённых копий этого браузера, с подписью источника. */
  async list(scope?: OfflineScope): Promise<OfflineSnapshot[]> {
    const key = scope ? offlineScopeKey(scope) : null;
    return this.transaction('readonly', async (sources, snapshots) => {
      const [registered, saved] = await Promise.all([request<Source[]>(sources.getAll()), request<OfflineSnapshot[]>(snapshots.getAll())]);
      const active = new Map(registered.filter((s) => s.active).map((s) => [s.id, s]));
      return saved.filter((item) => {
        const source = active.get(item.sourceKey);
        return item.version === 1 && (!key || item.scopeKey === key) && source?.generation === item.generation && source.scopeKey === item.scopeKey;
      }).sort((a, b) => b.savedAt - a.savedAt);
    });
  }

  async read(id: string, scope?: OfflineScope): Promise<OfflineSnapshot | null> {
    return (await this.list(scope)).find((item) => item.id === id) ?? null;
  }

  async remove(id: string): Promise<void> {
    await this.transaction('readwrite', async (sources, snapshots) => {
      const saved = await request<OfflineSnapshot[]>(snapshots.getAll());
      const removed = saved.find((item) => item.id === id);
      if (!removed) return;
      const source = await request<Source | undefined>(sources.get(removed.sourceKey));
      if (source) {
        source.generation = generation();
        sources.put(source);
        for (const item of saved) if (item.id !== id && item.sourceKey === source.id) snapshots.put({ ...item, generation: source.generation });
      }
      snapshots.delete(id);
    });
  }

  async purgeSource(scope: Pick<OfflineScope, 'origin' | 'storageKey'>): Promise<void> {
    const sourceKey = offlineSourceKey(scope);
    await this.transaction('readwrite', async (sources, snapshots) => {
      const saved = await request<OfflineSnapshot[]>(snapshots.getAll());
      for (const item of saved) if (item.sourceKey === sourceKey) snapshots.delete(item.id);
      const normalized = normalizeOfflineScope({ ...scope, access: 'owner' });
      sources.put({ id: sourceKey, sourceKey, scopeKey: '', scope: normalized, generation: generation(), active: false } satisfies Source);
    });
  }

  async clear(): Promise<void> {
    await this.transaction('readwrite', async (sources, snapshots) => {
      const registered = await request<Source[]>(sources.getAll());
      for (const source of registered) sources.put({ ...source, generation: generation() });
      snapshots.clear();
    });
  }
}

export const offlineStore = new OfflineStore();

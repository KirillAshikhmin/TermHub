import { normalizeOfflineScope, offlineScopeKey, offlineSourceKey, type OfflineScope } from './offline-store';

export interface DraftFile { name: string; path: string; image: boolean }
export interface Draft { text: string; files: DraftFile[] }
/** Сохраняется ДО act(). Отсутствие ответа оставляет эту попытку для явного восстановления. */
export interface PendingAttempt {
  key: string;
  text: string;
  at: number;
  knownHumanIds: string[];
  state: 'sending' | 'queued';
  over: boolean;
  transcript?: string;
}
interface RecoverableAttempt { key: string; text: string }
export interface DraftRecord extends Draft { pending: PendingAttempt | null; recoveries?: RecoverableAttempt[] }
export interface DraftStore {
  read(): DraftRecord;
  /** false — отказ/квота/отозванные права; прежняя запись остаётся. */
  write(draft: Draft): boolean;
  beginAttempt(attempt: PendingAttempt): boolean;
  /** Не очищает попытку, если другая вкладка уже записала другой ключ. */
  clearAttempt(key: string): boolean;
  /** После смены беседы текст этой попытки можно только вернуть в поле. */
  detachAttempt(key: string): boolean;
  /** Явный возврат текста из ожидающей или отсоединённой попытки одной записью. */
  restoreAttempt(key: string, current: Draft): Draft | null;
}

const PREFIX = 'termhub.chatDraft.v2.';
const GATE_PREFIX = 'termhub.draftSource.v1.';
const LEGACY_PREFIX = 'termhub.chatDraft.';
const MAX_RECORD = 512 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_RECORDS = 128;
interface Gate { scopeKey: string | null; generation: string }
const empty = (): DraftRecord => ({ text: '', files: [], pending: null });
const bytes = (value: string): number => new TextEncoder().encode(value).length;
const generation = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

function draftValue(raw: unknown): Draft | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<Draft>;
  if (typeof item.text !== 'string' || item.text.length > MAX_RECORD || !Array.isArray(item.files) || item.files.length > 64) return null;
  const files: DraftFile[] = [];
  for (const file of item.files) {
    if (!file || typeof file.path !== 'string' || typeof file.name !== 'string' || file.path.length > 4096 || file.name.length > 512 || file.path.includes('\0')) return null;
    files.push({ name: file.name, path: file.path, image: file.image === true });
  }
  return { text: item.text, files };
}

function pendingValue(raw: unknown): PendingAttempt | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<PendingAttempt>;
  if (typeof item.key !== 'string' || !item.key || item.key.length > 128 || typeof item.text !== 'string' || item.text.length > MAX_RECORD || !Number.isFinite(item.at) || !Array.isArray(item.knownHumanIds) || item.knownHumanIds.length > 5000 || !item.knownHumanIds.every((id) => typeof id === 'string' && id.length <= 2048) || !['sending', 'queued'].includes(item.state ?? '') || typeof item.over !== 'boolean') return null;
  const transcript = typeof item.transcript === 'string' && item.transcript.length > 0 && item.transcript.length <= 128 ? item.transcript : undefined;
  return {
    key: item.key, text: item.text, at: item.at!, knownHumanIds: [...item.knownHumanIds], state: item.state!, over: item.over,
    ...(transcript === undefined ? {} : { transcript }),
  };
}

function recoverableValue(raw: unknown): raw is RecoverableAttempt {
  if (!raw || typeof raw !== 'object') return false;
  const item = raw as Partial<RecoverableAttempt>;
  return typeof item.key === 'string' && item.key.length > 0 && item.key.length <= 128
    && typeof item.text === 'string' && item.text.length <= MAX_RECORD;
}

function sourceDraftKeys(sourceKey: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    try {
      const [storedSource] = JSON.parse(key.slice(PREFIX.length)) as unknown[];
      if (storedSource === sourceKey) keys.push(key);
    } catch { /* Чужая или повреждённая запись не имеет этого источника. */ }
  }
  return keys;
}

/** Вызывается при revoke/удалении агента даже без смонтированного composer. */
export function purgeDraftSource(scope: Pick<OfflineScope, 'origin' | 'storageKey'>): boolean {
  try {
    const sourceKey = offlineSourceKey(scope);
    // Сначала tombstone: поздний callback старого composer больше не сможет писать.
    localStorage.setItem(GATE_PREFIX + sourceKey, JSON.stringify({ scopeKey: null, generation: generation() } satisfies Gate));
    for (const key of sourceDraftKeys(sourceKey)) localStorage.removeItem(key);
    return true;
  } catch { return false; }
}

/** Вызывать только с подтверждённым scope, после list. Синхронен для input/teardown. */
export function createDraftStore(raw: OfflineScope, session: string): DraftStore {
  const scope = normalizeOfflineScope(raw);
  if (!session || session.length > 256 || (scope.access !== 'owner' && scope.access.session !== session)) throw new Error('draft-forbidden');
  const sourceKey = offlineSourceKey(scope), scopeKey = offlineScopeKey(scope);
  const gateKey = GATE_PREFIX + sourceKey, key = PREFIX + JSON.stringify([sourceKey, scopeKey, session]);
  let lease: Gate | null = null;
  try {
    const rawGate = JSON.parse(localStorage.getItem(gateKey) ?? 'null') as Gate | null;
    if (rawGate?.scopeKey === scopeKey && typeof rawGate.generation === 'string') lease = rawGate;
    else {
      lease = { scopeKey, generation: generation() };
      localStorage.setItem(gateKey, JSON.stringify(lease));
      for (const old of sourceDraftKeys(sourceKey)) localStorage.removeItem(old);
    }
  } catch { lease = null; }

  const current = (): boolean => {
    if (!lease) return false;
    const gate = JSON.parse(localStorage.getItem(gateKey) ?? 'null') as Gate | null;
    return gate?.scopeKey === lease.scopeKey && gate.generation === lease.generation;
  };
  const read = (): DraftRecord => {
    try {
      if (!current()) return empty();
      const raw = localStorage.getItem(key);
      if (!raw || bytes(raw) > MAX_RECORD) return empty();
      const value: unknown = JSON.parse(raw);
      const draft = draftValue(value);
      if (!draft) return empty();
      const record = value as Partial<DraftRecord>;
      const recoveries = Array.isArray(record.recoveries)
        ? record.recoveries.filter(recoverableValue).map(({ key: attemptKey, text }) => ({ key: attemptKey, text }))
        : [];
      return { ...draft, pending: pendingValue(record.pending), ...(recoveries.length ? { recoveries } : {}) };
    } catch { return empty(); }
  };
  const save = (value: DraftRecord): boolean => {
    try {
      if (!current()) return false;
      const raw = JSON.stringify(value);
      if (bytes(raw) > MAX_RECORD) return false;
      let count = 0, total = bytes(raw);
      for (let i = 0; i < localStorage.length; i++) {
        const other = localStorage.key(i);
        if (!other?.startsWith(PREFIX) || other === key) continue;
        count++; total += bytes(localStorage.getItem(other) ?? '');
      }
      if (count + 1 > MAX_RECORDS || total > MAX_TOTAL) return false;
      if (!value.text && value.files.length === 0 && !value.pending && !value.recoveries?.length) localStorage.removeItem(key);
      else localStorage.setItem(key, raw);
      return true;
    } catch { return false; }
  };
  return {
    read,
    write(value) {
      const draft = draftValue(value);
      return draft !== null && save({ ...read(), ...draft });
    },
    beginAttempt(value) {
      const attempt = pendingValue(value), previous = read();
      if (!attempt || (previous.pending && previous.pending.key !== attempt.key)) return false;
      if (previous.recoveries?.some((recovery) => recovery.key === attempt.key)) return false;
      // Тот же ключ никогда не получает другой payload: иначе дедупликация обманет UI.
      if (previous.pending && JSON.stringify(previous.pending) !== JSON.stringify(attempt)) return false;
      return save({ ...previous, pending: attempt });
    },
    clearAttempt(attemptKey) {
      const previous = read();
      return previous.pending?.key === attemptKey && save({ ...previous, pending: null });
    },
    detachAttempt(attemptKey) {
      const previous = read();
      if (previous.pending?.key !== attemptKey) return true;
      const { text } = previous.pending;
      return save({ ...previous, pending: null, recoveries: [...(previous.recoveries ?? []), { key: attemptKey, text }] });
    },
    restoreAttempt(attemptKey, current) {
      const previous = read();
      const matchesPending = previous.pending?.key === attemptKey;
      const attempt = matchesPending ? previous.pending : previous.recoveries?.find((recovery) => recovery.key === attemptKey);
      if (!attempt) return null;
      const draft = draftValue({ ...current, text: [attempt.text, current.text].filter(Boolean).join('\n') });
      if (!draft) return null;
      const recoveries = previous.recoveries?.filter((recovery) => recovery.key !== attemptKey);
      return save({ ...draft, pending: matchesPending ? null : previous.pending, ...(recoveries?.length ? { recoveries } : {}) }) ? draft : null;
    },
  };
}

/** У старого ключа нет сведений об агенте: переносить его в relay автоматически нельзя. */
export function readLegacyDraft(session: string): Draft | null {
  try {
    const raw = localStorage.getItem(LEGACY_PREFIX + session);
    return raw && bytes(raw) <= MAX_RECORD ? draftValue(JSON.parse(raw)) : null;
  } catch { return null; }
}

export function removeLegacyDraft(session: string): boolean {
  try { localStorage.removeItem(LEGACY_PREFIX + session); return true; } catch { return false; }
}

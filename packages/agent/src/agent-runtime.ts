// Состояние жизненного цикла отдельно от экрана: события не дают права нажимать клавиши.
// Codex пишет начало/конец хода в rollout. Читаем ограниченный хвост, дальше — только
// дописанные байты; пропуск начала, смена процесса или файла не восполняются догадкой.

import fsp from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { AgentActivity, AgentId } from '@termhub/protocol/chat';
import { codexClients, codexMeta, HEAD_BYTES } from './agent-transcript.js';
import { readClaudeActivity } from './agent-hooks.js';

export interface ActivityPlace {
  agent: AgentId;
  session: string;
  pane: string;
  file?: string;
  socketName?: string;
  home?: string;
  dataDir?: string;
}

export interface ActivityGeneration {
  id: string;
  startedAt: number;
}

export interface ActivitySources {
  now(): number;
  generation(place: ActivityPlace): Promise<ActivityGeneration | undefined>;
}

/** После двух минут без подтверждённого события остаётся только текущий экран. */
export const ACTIVITY_MAX_AGE_MS = 2 * 60 * 1000;
const MAX_READ = 256 * 1024;
const MAX_LINE = 16 * 1024;
const MAX_CACHE = 64;
const ANCHOR_BYTES = 128;
const CLOCK_SKEW_MS = 5000;

interface Tail {
  file: string;
  generation: string;
  identity: string;
  head: string;
  offset: number;
  pending: Buffer;
  dropping: boolean;
  anchor: Buffer;
  activity?: AgentActivity;
}

/** Экземпляр для тестов с настоящими файлами и подменёнными часами/поколением процесса. */
export function createStructuredActivity(over: Partial<ActivitySources> = {}): (place: ActivityPlace) => Promise<AgentActivity | undefined> {
  const src: ActivitySources = { now: () => Date.now(), generation: codexGeneration, ...over };
  const cache = new Map<string, Tail>();
  const pending = new Map<string, Promise<unknown>>();

  async function read(place: ActivityPlace, key: string): Promise<AgentActivity | undefined> {
    if (place.agent === 'claude') {
      cache.delete(key);
      return readClaudeActivity(place, { now: src.now });
    }
    if (place.agent !== 'codex' || !place.file) {
      cache.delete(key);
      return undefined;
    }
    let handle: FileHandle | undefined;
    try {
      handle = await fsp.open(place.file, 'r');
      const stat = await handle.stat();
      if (!stat.isFile()) return undefined;
      const generation = await src.generation(place);
      if (!generation || !Number.isFinite(generation.startedAt)) {
        cache.delete(key);
        return undefined;
      }
      const head = (await chunk(handle, 0, Math.min(stat.size, HEAD_BYTES))).toString('utf8').split('\n')[0]!;
      const meta = codexMeta(head);
      if (!meta?.root || !meta.thread) {
        cache.delete(key);
        return undefined;
      }
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      let tail = cache.get(key);
      let valid = tail && tail.file === place.file && tail.generation === generation.id && tail.identity === identity &&
        tail.head === head && tail.offset <= stat.size && stat.size - tail.offset <= MAX_READ;
      if (valid && tail) {
        const anchor = await chunk(handle, Math.max(0, tail.offset - ANCHOR_BYTES), Math.min(tail.offset, ANCHOR_BYTES));
        valid = anchor.equals(tail.anchor);
      }
      if (!valid || !tail) {
        const offset = Math.max(0, stat.size - MAX_READ);
        tail = { file: place.file, generation: generation.id, identity, head, offset, pending: Buffer.alloc(0), dropping: offset > 0, anchor: Buffer.alloc(0) };
        cache.delete(key);
        cache.set(key, tail);
        while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
      }
      const bytes = await chunk(handle, tail.offset, stat.size - tail.offset);
      tail.offset += bytes.length;
      const now = src.now();
      parseTail(tail, bytes, generation.startedAt, now);
      tail.anchor = await chunk(handle, Math.max(0, tail.offset - ANCHOR_BYTES), Math.min(tail.offset, ANCHOR_BYTES));
      const state = tail.activity;
      return state && now >= state.at - CLOCK_SKEW_MS && now - state.at <= ACTIVITY_MAX_AGE_MS ? { ...state } : undefined;
    } catch {
      cache.delete(key);
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  return (place) => {
    const key = `${place.socketName ?? ''}\0${place.session}\0${place.pane}`;
    const next = (pending.get(key) ?? Promise.resolve()).then(() => read(place, key));
    pending.set(key, next);
    void next.finally(() => { if (pending.get(key) === next) pending.delete(key); });
    return next;
  };
}

export const structuredActivity = createStructuredActivity();

async function codexGeneration(place: ActivityPlace): Promise<ActivityGeneration | undefined> {
  const rows = await codexClients(place.pane, { home: place.home, socketName: place.socketName });
  if (rows.length === 0) return undefined;
  return {
    id: rows.map((row) => `${row.pid}:${row.startedAt.getTime()}`).sort().join(','),
    startedAt: Math.max(...rows.map((row) => row.startedAt.getTime())),
  };
}

async function chunk(handle: FileHandle, from: number, size: number): Promise<Buffer> {
  const buf = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buf, 0, size, from);
  return buf.subarray(0, bytesRead);
}

function parseTail(tail: Tail, bytes: Buffer, startedAt: number, now: number): void {
  const data = Buffer.concat([tail.pending, bytes]);
  let from = 0;
  let newline: number;
  while ((newline = data.indexOf(10, from)) >= 0) {
    if (!tail.dropping && newline - from <= MAX_LINE) {
      const event = lifecycle(data.subarray(from, newline).toString('utf8'), startedAt, now);
      if (event && (!tail.activity || event.at >= tail.activity.at)) {
        if (event.start || (tail.activity?.kind === 'working' && event.turn === tail.activity.turn)) {
          const { start: _start, ...activity } = event;
          tail.activity = activity;
        }
      }
    }
    tail.dropping = false;
    from = newline + 1;
  }
  const rest = data.subarray(from);
  if (rest.length > MAX_LINE || tail.dropping) {
    tail.pending = Buffer.alloc(0);
    tail.dropping = true;
  } else tail.pending = Buffer.from(rest);
}

function lifecycle(line: string, startedAt: number, now: number): (AgentActivity & { start: boolean }) | undefined {
  let rec: Record<string, unknown> | undefined;
  try { rec = object(JSON.parse(line)); } catch { return undefined; }
  const payload = object(rec?.payload);
  if (rec?.type !== 'event_msg' || !payload) return undefined;
  const type = payload.type;
  if (type !== 'task_started' && type !== 'task_complete' && type !== 'turn_aborted') return undefined;
  const turn = id(payload.root_turn_id) ?? id(payload.turn_id);
  const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  if (!turn || !Number.isFinite(at) || at < startedAt || at > now + CLOCK_SKEW_MS) return undefined;
  const error = type === 'task_complete' ? errorMessage(payload.error) : undefined;
  return {
    source: 'codex-transcript', kind: type === 'task_started' ? 'working' : error ? 'error' : 'idle',
    at, observedAt: now, turn, start: type === 'task_started', ...(error ? { message: error } : {}),
  };
}

function id(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

function errorMessage(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const message = typeof value === 'string' ? value : object(value)?.message;
  return typeof message === 'string' && message.trim() ? message.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 512) : 'Agent turn failed';
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

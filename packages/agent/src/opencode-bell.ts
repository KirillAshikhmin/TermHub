// Колокольчик сессий opencode: tmux bell-флаг opencode не поднимает (его TUI не звонит),
// поэтому завершение хода агент замечает сам — по последней записи `idle` беседы в базе
// opencode. Запись `idle` пишется, когда ход окончен (успех, ошибка, прерывание), и
// только ей; `assistant` при этом ещё пишется. Звонок — переход к новому `idle`:
// «закончил», а не «пишет».
//
// Детектор без состояния наружу: каждый вызов дёшев (одна открытая на чтение база и один
// SELECT), сбой отвечает «не звонить». Первое появление сессии только запоминается —
// иначе после старта агента зазвонили бы все давно завершённые беседы.

import type { TranscriptResult } from './agent-transcript.js';
import { resolve as resolvePane } from './agent-transcript.js';
import { openOpencodeDb, opencodeDbExists } from './opencode-db.js';
import { runTmux } from './tmux-run.js';
import { isSessionEndedError } from './tmux-session.js';

/** Адрес активной панели сессии — в виде, которого ждёт определитель. */
const PANE_FORMAT = '#{session_name}:#{window_id}.#{pane_id}';
const PANE_RE = /^.+:@\d+\.%\d+$/;
const TMUX_TIMEOUT_MS = 3000;

/** Шов: живой tmux, определитель и чтение базы подменяются в тестах. */
export interface OpencodeBellSources {
  socketName?: string;
  /** Активная панель сессии; нет сессии или панели — undefined. */
  activePane(session: string): Promise<string | undefined>;
  /** Определитель: какой агент в панели и какая беседа (для opencode — база и id). */
  resolve(pane: string): Promise<TranscriptResult>;
  /** `seq` последней записи `idle` беседы в базе; нет ни одной — undefined. Не бросает. */
  lastIdle(db: string, session: string): Promise<number | undefined>;
}

const defaults = {
  activePane: async (session: string, socketName?: string): Promise<string | undefined> => {
    const out = await runTmux(['display-message', '-p', '-t', `=${session}:`, PANE_FORMAT], { socketName, timeoutMs: TMUX_TIMEOUT_MS });
    const pane = out.trim();
    return PANE_RE.test(pane) ? pane : undefined;
  },
  resolve: (pane: string) => resolvePane(pane),
  lastIdle: async (db: string, session: string): Promise<number | undefined> => {
    if (!(await opencodeDbExists(db))) return undefined;
    const conn = await openOpencodeDb(db);
    try {
      const row = conn.prepare("SELECT seq FROM session_message WHERE session_id = ? AND type = 'idle' ORDER BY seq DESC LIMIT 1").get(session);
      return row === undefined ? undefined : Number((row as { seq: unknown }).seq);
    } finally {
      conn.close();
    }
  },
};

/** Ключ памяти: беседа в базе (сокет tmux не входит — база общая у всех сессий). */
function memoryKey(db: string, session: string): string {
  return `${db}\u0000${session}`;
}

/** Детектор звонка opencode. `probe(name, command)` возвращает true, когда у сессии
 *  появился новый завершённый ход; повторные вызовы до следующего хода — false. */
export function opencodeBellProbe(sources?: Partial<OpencodeBellSources>): (session: string, command: string) => Promise<boolean> {
  const src = { ...defaults, ...sources };
  const prev = new Map<string, number>();
  return async (session, command) => {
    // Не opencode — быстро мимо: определитель (ps/lsof) здесь не дёргаем.
    if (!/^opencode\b/.test(command)) return false;
    try {
      const pane = await src.activePane(session);
      if (!pane) return false;
      const found = await src.resolve(pane);
      if (!found.ok || found.agent !== 'opencode') return false;
      const db = found.files.at(-1);
      if (!db || !found.session) return false;
      const last = await src.lastIdle(db, found.session);
      const key = memoryKey(db, found.session);
      const known = prev.get(key);
      if (last === undefined) return false;
      prev.set(key, last);
      return known !== undefined && last > known;
    } catch (err) {
      if (isSessionEndedError(err)) return false;
      return false;
    }
  };
}

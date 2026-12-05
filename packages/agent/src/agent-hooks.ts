// Per-launch hooks Claude: только метаданные жизненного цикла, без текста запросов,
// инструментов и ответов. Запись привязана к nonce запуска, процессу панели, серверу
// tmux и текущему transcript. Любая нестыковка оставляет индикатор источнику экрана.

import fsp from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { AgentActivity } from '@termhub/protocol/chat';
import { configDir } from './paths.js';
import { runTmux } from './tmux-run.js';
import { findSessionId, SESSION_ID_FORMAT } from './tmux-session.js';

export interface HookBinding {
  pane: string;
  panePid: number;
  sessionId: string;
  sessionCreated: number;
  serverPid: number;
  socketPath: string;
}

export interface HookPlace {
  session: string;
  pane?: string;
  socketName?: string;
  file?: string;
  dataDir?: string;
}

export interface HookSources {
  now(): number;
  binding(place: HookPlace): Promise<HookBinding>;
  ownsProcess(panePid: number): Promise<boolean>;
}

export interface ClaudeHookLaunch {
  args: string[];
  /** После успешного new-session: nonce ещё не давал прав прежним/чужим процессам. */
  activate(): Promise<void>;
  /** Отказ запуска или завершение владельца: снимает только свой nonce. */
  dispose(): Promise<void>;
}

interface TranscriptIdentity {
  file: string;
  sessionId: string;
  identity?: string;
  size: number;
}

interface HookRecord {
  schema: 1;
  nonce: string;
  session: string;
  socketName?: string;
  createdAt: number;
  binding: HookBinding;
  transcript?: TranscriptIdentity;
  activity?: AgentActivity;
  ended?: boolean;
}

const EVENTS = ['UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const;
const ERRORS = new Set(['rate_limit', 'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error', 'invalid_request', 'model_not_found', 'server_error', 'max_output_tokens', 'cloud_credential_error', 'unknown']);
const MAX_INPUT = 64 * 1024;
const MAX_RECORD = 16 * 1024;
const MAX_AGE = 2 * 60 * 1000;
const NONCE = /^[a-f0-9]{48}$/;
const BINDING_FORMAT = '#{session_name}:#{window_id}.#{pane_id}\t#{pane_pid}\t#{session_id}\t#{session_created}\t#{pid}\t#{socket_path}';

/** SessionService вызывает фабрику только для opt-in agentEvents перед выбранным
 *  фактическим именем. Она не меняет ~/.claude/settings.json и не запускает Claude. */
export async function prepareClaudeHooks(
  opts: { session: string; cwd?: string; socketName?: string; dataDir?: string },
  over: Partial<HookSources> = {},
): Promise<ClaudeHookLaunch> {
  if (!/^[\w.-]{1,40}$/.test(opts.session)) throw new Error('Invalid hook session name');
  const src = sources(over);
  const nonce = randomBytes(24).toString('hex');
  const dir = hookDir(opts);
  const helper = fileURLToPath(new URL('../bin/agent-hook.js', import.meta.url));
  const command = [process.execPath, helper, dir, nonce].map(shellQuote).join(' ');
  const hooks = Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [{ type: 'command', command, timeout: 3 }] }]]));
  let activated = false;
  return {
    args: ['--settings', JSON.stringify({ hooks })],
    async activate() {
      if (activated) return;
      const binding = await src.binding(opts);
      if (!binding.pane.startsWith(`${opts.session}:`)) throw new Error('Hook pane does not belong to session');
      await privateDir(path.resolve(opts.dataDir ?? configDir()));
      await privateDir(path.dirname(dir));
      await privateDir(dir);
      const written = await locked(dir, async () => {
        const record: HookRecord = {
          schema: 1, nonce, session: opts.session, ...(opts.socketName === undefined ? {} : { socketName: opts.socketName }),
          createdAt: src.now(), binding,
        };
        await atomicRecord(dir, record);
        return true;
      });
      if (!written) throw new Error('Hook metadata is busy');
      activated = true;
    },
    async dispose() {
      await locked(dir, async () => {
        const current = await readRecord(dir);
        if (current?.nonce === nonce) await fsp.unlink(path.join(dir, 'active.json'));
        return true;
      }).catch(() => undefined);
    },
  };
}

/** Единственная функция, принимающая hook JSON: возвращает факт записи, но никогда
 *  не печатает ответ Claude. Шов в тестах заменяет tmux/ps, а файлы остаются настоящими. */
export async function collectClaudeHook(
  dir: string,
  nonce: string,
  input: unknown,
  over: Partial<HookSources> & { env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  try {
    if (!path.isAbsolute(dir) || !NONCE.test(nonce)) return false;
    const raw = object(input);
    if (!raw || (raw.agent_id !== undefined && raw.agent_id !== '')) return false;
    if (typeof raw.hook_event_name !== 'string' || !EVENTS.includes(raw.hook_event_name as typeof EVENTS[number])) return false;
    const event = raw.hook_event_name;
    const sessionId = identifier(raw.session_id);
    const turn = identifier(raw.prompt_id);
    const file = typeof raw.transcript_path === 'string' ? raw.transcript_path : '';
    if (!sessionId || !validFile(file, sessionId) || (event !== 'SessionEnd' && !turn)) return false;
    const src = sources(over);
    const env = over.env ?? process.env;
    const current = await readRecord(dir);
    if (!current || current.ended || current.nonce !== nonce || !environmentMatches(current.binding, env)) return false;
    const live = await src.binding({ session: current.session, pane: current.binding.pane, socketName: current.socketName });
    if (!sameBinding(live, current.binding) || !await src.ownsProcess(live.panePid)) return false;
    const transcript = await transcriptIdentity(file, sessionId);
    return await locked(dir, async () => {
      const record = await readRecord(dir);
      if (!record || record.ended || record.nonce !== nonce || !sameBinding(live, record.binding)) return false;
      const now = src.now();
      if (!Number.isFinite(now) || now < record.createdAt) return false;
      if (event !== 'UserPromptSubmit' && !sameTranscript(record.transcript, transcript)) return false;
      if (event === 'SessionEnd') {
        delete record.activity;
        record.ended = true;
      } else {
        if (event !== 'UserPromptSubmit' && record.activity?.turn !== turn) return false;
        if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && record.activity?.kind !== 'working') return false;
        const kind = event === 'Stop' ? 'idle' : event === 'StopFailure' ? 'error' : 'working';
        // StopFailure.error — только код из whitelist, а не error_details/ответ агента.
        const message = kind === 'error' ? typeof raw.error === 'string' && ERRORS.has(raw.error) ? raw.error : 'unknown' : undefined;
        record.transcript = transcript;
        record.activity = { kind, source: 'claude-hook', at: now, observedAt: now, turn: turn!, ...(message ? { message } : {}) };
      }
      await atomicRecord(dir, record);
      return true;
    });
  } catch {
    return false;
  }
}

/** Только свежая запись того же файла и текущего процесса панели. Hook не подменяет
 *  распознанный экран: в частности Stop может быть заблокирован другим hook. */
export async function readClaudeActivity(place: HookPlace, over: Partial<HookSources> = {}): Promise<AgentActivity | undefined> {
  try {
    if (!place.pane || !place.file) return undefined;
    const src = sources(over);
    const record = await readRecord(hookDir(place));
    if (!record || record.ended || !record.activity || record.session !== place.session || record.socketName !== place.socketName ||
      record.binding.pane !== place.pane || record.transcript?.file !== path.resolve(place.file)) return undefined;
    const now = src.now();
    if (now < record.activity.at || now - record.activity.at > MAX_AGE) return undefined;
    const transcript = await transcriptIdentity(place.file, record.transcript.sessionId);
    if (!transcript.identity || !record.transcript.identity || !sameTranscript(record.transcript, transcript)) return undefined;
    const binding = await src.binding(place);
    if (!sameBinding(binding, record.binding)) return undefined;
    return { ...record.activity };
  } catch {
    return undefined;
  }
}

/** CLI helper: stdin ограничен, лишние поля никогда не попадают на диск. Таймаут и
 *  безусловный exit 0 дополнительно ставит bin/agent-hook.js. */
export async function runClaudeHook(argv: string[], stdin: Readable = process.stdin): Promise<void> {
  try {
    if (argv.length !== 2 || !path.isAbsolute(argv[0]!) || !NONCE.test(argv[1]!)) return;
    const buffer = Buffer.alloc(MAX_INPUT);
    let size = 0;
    for await (const value of stdin) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value as string);
      if (size + bytes.length > MAX_INPUT) return;
      bytes.copy(buffer, size);
      size += bytes.length;
    }
    await collectClaudeHook(argv[0]!, argv[1]!, JSON.parse(buffer.subarray(0, size).toString('utf8')));
  } catch {
    // Никаких console/stderr: ошибки наблюдателя не вмешиваются в ход Claude.
  }
}

function sources(over: Partial<HookSources>): HookSources {
  return { now: () => Date.now(), binding: currentBinding, ownsProcess: belongsToPane, ...over };
}

function hookDir(place: Pick<HookPlace, 'session' | 'socketName' | 'dataDir'>): string {
  const key = createHash('sha256').update(JSON.stringify([place.socketName ?? '', place.session])).digest('hex');
  return path.join(path.resolve(place.dataDir ?? configDir()), 'agent-events', key);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

async function currentBinding(place: HookPlace): Promise<HookBinding> {
  const opts = { socketName: place.socketName, timeoutMs: 1000 };
  const pane = place.pane && /%\d+$/.exec(place.pane)?.[0];
  const target = pane ?? `${findSessionId(await runTmux(['list-sessions', '-F', SESSION_ID_FORMAT], opts), place.session)}:`;
  const parts = (await runTmux(['display-message', '-p', '-t', target, BINDING_FORMAT], opts)).trimEnd().split('\t');
  const found = parseBinding({ pane: parts[0], panePid: Number(parts[1]), sessionId: parts[2], sessionCreated: Number(parts[3]), serverPid: Number(parts[4]), socketPath: parts[5] });
  if (!found || !found.pane.startsWith(`${place.session}:`)) throw new Error('Current hook pane is unavailable');
  return found;
}

async function belongsToPane(panePid: number): Promise<boolean> {
  const rows = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 1000 }, (err, out) => err ? reject(err) : resolve(out));
  });
  const parents = new Map<number, number>();
  for (const line of rows.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  let pid = process.pid;
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    if (pid === panePid) return true;
    pid = parents.get(pid) ?? 0;
  }
  return false;
}

function environmentMatches(binding: HookBinding, env: NodeJS.ProcessEnv): boolean {
  const tmux = /^(.*),(\d+),\d+$/.exec(env.TMUX ?? '');
  return env.TMUX_PANE === /%\d+$/.exec(binding.pane)?.[0] && !!tmux && tmux[1] === binding.socketPath && Number(tmux[2]) === binding.serverPid;
}

function sameBinding(a: HookBinding, b: HookBinding): boolean {
  return a.pane === b.pane && a.panePid === b.panePid && a.sessionId === b.sessionId && a.sessionCreated === b.sessionCreated && a.serverPid === b.serverPid && a.socketPath === b.socketPath;
}

function validFile(file: string, sessionId: string): boolean {
  return file.length <= 4096 && path.isAbsolute(file) && !/[\x00-\x1f\x7f]/.test(file) && path.basename(file) === `${sessionId}.jsonl` && !file.split(path.sep).includes('subagents');
}

async function transcriptIdentity(file: string, sessionId: string): Promise<TranscriptIdentity> {
  const canonical = path.resolve(file);
  try {
    const stat = await fsp.stat(canonical);
    if (!stat.isFile()) throw new Error('Transcript is not a file');
    return { file: canonical, sessionId, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`, size: stat.size };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { file: canonical, sessionId, size: 0 };
  }
}

function sameTranscript(a: TranscriptIdentity | undefined, b: TranscriptIdentity): boolean {
  return !!a && a.file === b.file && a.sessionId === b.sessionId && (!a.identity || a.identity === b.identity) && b.size >= a.size;
}

async function privateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Hook directory is not private');
  await fsp.chmod(dir, 0o700);
}

/** Пропущенный параллельный hook безопаснее перестановки начала/конца двух ходов.
 *  Короткая блокировка не держится во время ps/tmux; на аварии она остаётся fail-closed. */
async function locked(dir: string, job: () => Promise<boolean>): Promise<boolean> {
  const lock = path.join(dir, '.lock');
  for (let attempt = 0; attempt < 5; attempt++) {
    try { await fsp.mkdir(lock, { mode: 0o700 }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    try { return await job(); } finally { await fsp.rmdir(lock); }
  }
  return false;
}

async function atomicRecord(dir: string, record: HookRecord): Promise<void> {
  const text = JSON.stringify(record);
  if (Buffer.byteLength(text) > MAX_RECORD) throw new Error('Hook record is too large');
  const file = path.join(dir, `.event-${randomBytes(8).toString('hex')}`);
  try {
    await fsp.writeFile(file, text, { mode: 0o600, flag: 'wx' });
    await fsp.rename(file, path.join(dir, 'active.json'));
  } finally { await fsp.unlink(file).catch(() => undefined); }
}

async function readRecord(dir: string): Promise<HookRecord | undefined> {
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    const parent = await fsp.lstat(dir);
    if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o077) !== 0) return undefined;
    handle = await fsp.open(path.join(dir, 'active.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_RECORD || (stat.mode & 0o077) !== 0) return undefined;
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const raw = object(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
    const binding = parseBinding(raw?.binding);
    if (!raw || raw.schema !== 1 || typeof raw.nonce !== 'string' || !NONCE.test(raw.nonce) || typeof raw.session !== 'string' ||
      (raw.socketName !== undefined && typeof raw.socketName !== 'string') || !finite(raw.createdAt) || !binding) return undefined;
    const transcript = object(raw.transcript);
    let saved: TranscriptIdentity | undefined;
    if (transcript) {
      const sessionId = identifier(transcript.sessionId);
      if (!sessionId || typeof transcript.file !== 'string' || !validFile(transcript.file, sessionId) || !finite(transcript.size) ||
        (transcript.identity !== undefined && typeof transcript.identity !== 'string')) return undefined;
      saved = { file: transcript.file, sessionId, size: transcript.size, ...(typeof transcript.identity === 'string' ? { identity: transcript.identity } : {}) };
    }
    const state = object(raw.activity);
    let activity: AgentActivity | undefined;
    if (state) {
      const turn = identifier(state.turn);
      if (state.source !== 'claude-hook' || !['working', 'idle', 'error'].includes(String(state.kind)) || !finite(state.at) || !finite(state.observedAt) || !turn) return undefined;
      activity = { kind: state.kind as AgentActivity['kind'], source: 'claude-hook', at: state.at, observedAt: state.observedAt, turn,
        ...(typeof state.message === 'string' && ERRORS.has(state.message) ? { message: state.message } : {}) };
    }
    return { schema: 1, nonce: raw.nonce, session: raw.session, createdAt: raw.createdAt, binding,
      ...(typeof raw.socketName === 'string' ? { socketName: raw.socketName } : {}), ...(saved ? { transcript: saved } : {}),
      ...(activity ? { activity } : {}), ...(raw.ended === true ? { ended: true } : {}) };
  } catch { return undefined; } finally { await handle?.close(); }
}

function parseBinding(value: unknown): HookBinding | undefined {
  const raw = object(value);
  if (!raw || typeof raw.pane !== 'string' || !/^.+:@\d+\.%\d+$/.test(raw.pane) || !positive(raw.panePid) ||
    typeof raw.sessionId !== 'string' || !/^\$\d+$/.test(raw.sessionId) || !finite(raw.sessionCreated) || !positive(raw.serverPid) ||
    typeof raw.socketPath !== 'string' || !path.isAbsolute(raw.socketPath)) return undefined;
  return { pane: raw.pane, panePid: raw.panePid, sessionId: raw.sessionId, sessionCreated: raw.sessionCreated, serverPid: raw.serverPid, socketPath: raw.socketPath };
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function positive(value: unknown): value is number {
  return finite(value) && Number.isInteger(value) && value > 0;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

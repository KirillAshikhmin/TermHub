// Обёртка агента над tmux: список/создание/убийство сессий, перечисление
// каталогов под корнями и поллинг колокольчиков (bell). Все вызовы tmux — через общий
// runTmux (execFile, без shell). В тестах используется изолированный сокет (socketName → -L).

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { SessionInfo } from '@termhub/protocol';
import type { ResumeDescriptor } from '@termhub/protocol/workbench';
import { sessionManaged, sessionWorking, sessionTitleText } from '@termhub/protocol';
import { findSessionId, isExistingSessionName, literalTmuxName, SESSION_ID_FORMAT } from './tmux-session.js';
export { isExistingSessionName } from './tmux-session.js';
import { runTmux, isNoServerError, type TmuxError } from './tmux-run.js';
import type { SessionChange } from './workbench-autosave.js';
import { validResume, workbenchSubpath } from './workbench-request.js';
import { CODEX_TIMER } from './agent-profiles.js';

const POLL_INTERVAL_MS = 2000;

/** Форматы вывода tmux (поля разделены табом). */
const SESSION_FORMAT =
  '#{?@termhub_gradle_cmd,,#{session_name}\t#{session_path}\t#{session_activity}\t#{session_attached}\t#{pane_title}}';
// У отключённого Codex session_activity может стоять весь ход. C/r ищет
// таймер на видимом экране и отдаёт номер строки (0, если нет совпадения).
// Содержимое панели в список не попадает, отдельный capture-pane не нужен.
const PANE_FORMAT = '#{session_name}\t#{pane_current_command}\t#{window_bell_flag}' +
  '#{?#{m/r:^(codex|node)$,#{pane_current_command}},:#{C/r:^[^ ›].*' + CODEX_TIMER + '},}';

// «Работает ли» определяется общим с вебом правилом (protocol/session-title):
// индикатор в начале pane_title, кроме ✳. Своя копия регулярки тут уже приводила
// к расхождению — Claude Code сменил спиннер, и агент с вебом сломались порознь.
// ✳ (ожидание) НЕ считаем звонком: это дефолтное состояние idle-сессии, висит
// даже на свежей, где ничего не вводили.

/** Команды-оболочки: их не считаем «командой сессии» (см. выбор command). */
const SHELL_COMMANDS = new Set(['zsh', 'bash', 'sh', '-zsh', 'login']);

/** Консервативные имена для формы создания: буквы/цифры, «_», «-».
 *  Существующие сессии из shell могут содержать точки и требуют точной адресации. */
const NAME_RE = /^[\w-]{1,40}$/;
/** Имя каталога: ровно одно имя, без слэша, NUL и управляющих символов (таб/перевод строки). */
const DIR_RE = /^[^/\0\t\n\r]+$/;

/** Имя сессии, которое TermHub умеет СОЗДАВАТЬ (контракт create). */
export function isCreatableSessionName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Предел длины имени сессии (тот же, что в NAME_RE). */
const NAME_MAX = 40;
/** Потолок перебора числовых суффиксов в pickFreeName — практически недостижим. */
const MAX_NAME_PROBES = 10_000;

/** Свободное имя по базе: сама база, если не занята, иначе `<база><n>` для n = 1, 2, … —
 *  первое незанятое (дыры заполняются). Суффикс клеится без разделителя, база при нужде
 *  обрезается, чтобы уложиться в NAME_MAX; цифры на конце базы не разбираются (`v2` → `v21`). */
export function pickFreeName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 1; n <= MAX_NAME_PROBES; n++) {
    const suffix = String(n);
    const candidate = base.slice(0, NAME_MAX - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`No free session name for «${base}»: all numbered variants up to ${MAX_NAME_PROBES} are taken`);
}

/** Допустимые пресеты создаваемой сессии. «zsh» — просто оболочка, остальные
 *  запускают одноимённую команду поверх неё (см. create). */
export const SESSION_PRESETS = ['zsh', 'claude', 'codex', 'opencode'] as const;
export type SessionPreset = (typeof SESSION_PRESETS)[number];
const PRESETS = new Set<string>(SESSION_PRESETS);

export interface SavedSessionStart {
  name: string; root: string; subpath: string; preset: SessionPreset; tag: string;
  resume?: ResumeDescriptor; command?: string; agentEvents?: boolean;
  /** Workbench уже проверил живую беседу; известное несовпадение нельзя скрыть launch-tag. */
  reuseTagged?: boolean;
}
export interface SavedSessionDescription {
  name: string; cwd: string; preset?: SessionPreset; identity: string;
  tag?: string; launchIdentity?: string; resume?: ResumeDescriptor; agentEvents?: boolean; commandHash?: string;
}
export interface PreparedClaudeLaunch {
  args: string[]; activate?: () => Promise<void>; dispose?: () => Promise<void>;
}
export type PrepareClaude = (session: string, cwd: string) => Promise<PreparedClaudeLaunch>;

function presetArgv(preset: SessionPreset, resume?: ResumeDescriptor): string[] {
  if (preset === 'claude') return ['claude', ...(resume ? ['--resume', resume.id] : [])];
  if (preset === 'codex') return ['codex', '-c', 'tui.animations=false', '-c', 'tui.terminal_title=["activity","thread-title"]',
    ...(resume ? ['resume', resume.id] : []), '--no-alt-screen'];
  return preset === 'opencode' ? ['opencode'] : [];
}

function commandPreset(command: string): SessionPreset | undefined {
  const name = path.basename(command);
  if (SHELL_COMMANDS.has(name)) return 'zsh';
  if (name === 'codex' || name === 'opencode' || name === 'claude') return name;
  if (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(name)) return 'claude';
  return undefined;
}

const GENERATION_FORMAT = '#{pid}:#{session_id}:#{session_created}:#{pane_id}:#{pane_pid}';
function generation(output: string): string | undefined {
  const value = output.trim();
  return /^\d+:\$\d+:\d+:%\d+:\d+$/.test(value) ? value : undefined;
}

const SAVED_DESCRIPTION_FORMAT = '#{session_id}\t#{session_created}\t#{pid}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}\t#{@termhub_workbench_entry}\t#{@termhub_saved_preset}\t#{@termhub_saved_resume}\t#{@termhub_agent_events}\t#{@termhub_saved_command}\t#{@termhub_saved_generation}';
const SAVED_TAG_FORMAT = '#{session_name}\t#{@termhub_workbench_entry}';
function commandHash(command?: string): string { return command ? createHash('sha256').update(command).digest('hex') : ''; }

/** Оболочки, которые понимают `-lic 'exec "$@"' <arg0> <argv…>`. */
const ARGV_SHELLS = new Set(['zsh', 'bash']);

/** argv пресета — через login-интерактивную оболочку пользователя. Агент под launchd/systemd
 *  живёт с PATH, снятым при установке службы, а `claude`/`opencode` часто лежат в каталогах,
 *  которые добавляет только ~/.zshrc (~/.local/bin, ~/.opencode/bin): `zsh -c claude` его не
 *  читает, команда не находится, и сессия гаснет сразу (последняя — вместе с сервером tmux).
 *  Строка оболочки постоянная, argv едет позиционными параметрами — подстановки нет; `exec`
 *  оставляет в панели сам процесс агента. Незнакомая оболочка — argv как есть. */
export function presetCommand(shell: string | undefined, argv: string[]): string[] {
  if (!shell || !path.isAbsolute(shell)) return argv;
  const name = path.basename(shell);
  if (!ARGV_SHELLS.has(name)) return argv;
  return [shell, '-lic', 'exec "$@"', name, ...argv];
}

/** Login-оболочка пользователя из passwd: $SHELL у службы бывает не задан. */
function loginShell(): string | undefined {
  try {
    return os.userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

/** Сырой формат «только имя» — для подбора свободного имени (см. takenNames). */
const NAME_ONLY_FORMAT = '#{session_name}';
/** Сколько раз create с autoName переигрывает «duplicate session» от tmux (гонка двух создающих). */
const DUPLICATE_RETRIES = 5;

/** «duplicate session: <имя>» — tmux отказал в new-session, потому что имя уже занято. */
function isDuplicateSessionError(err: unknown): boolean {
  const e = err as TmuxError;
  const stderr = typeof e.stderr === 'string' ? e.stderr : '';
  return e.code === 1 && /duplicate session/i.test(stderr);
}

/** Разбивает вывод tmux на непустые строки. */
function nonEmptyLines(out: string): string[] {
  return out.split('\n').filter((l) => l.length > 0);
}

/** Собирает SessionInfo[] из вывода list-sessions и list-panes. */
export function parseListOutput(sessionsOut: string, panesOut: string): SessionInfo[] {
  const commandsBySession = new Map<string, string[]>();
  const bellBySession = new Map<string, boolean>();
  const working = new Set<string>();
  for (const line of nonEmptyLines(panesOut)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    // name = первое поле, bell[:строка таймера] = последнее, command = всё между ними (склеено табом обратно —
    // единственное поле, способное содержать таб, это command).
    const name = parts[0]!;
    const [bellFlag, timerRow] = parts[parts.length - 1]!.split(':');
    if (Number(timerRow) > 0) working.add(name);
    const command = parts.slice(1, -1).join('\t');
    const commands = commandsBySession.get(name) ?? [];
    commands.push(command);
    commandsBySession.set(name, commands);
    bellBySession.set(name, (bellBySession.get(name) ?? false) || bellFlag === '1');
  }

  const result: SessionInfo[] = [];
  for (const line of nonEmptyLines(sessionsOut)) {
    const parts = line.split('\t');
    if (parts.length < 5) continue;
    // name = первое поле; title, attached, activity = три последних; path = всё между
    // ними (склеено табом обратно — единственное поле, способное содержать таб, это
    // session_path; в заголовке табов нет).
    const name = parts[0]!;
    const title = parts[parts.length - 1]!;
    const attached = parts[parts.length - 2]!;
    const activity = parts[parts.length - 3]!;
    const sessionPath = parts.slice(1, -3).join('\t');
    const commands = commandsBySession.get(name) ?? [];
    const command = commands.find((c) => c.length > 0 && !SHELL_COMMANDS.has(c)) ?? 'zsh';
    result.push({
      name,
      path: sessionPath,
      command,
      activityTs: Number(activity) * 1000,
      attached: Number(attached),
      ...(working.has(name) ? { working: true } : {}),
      bell: bellBySession.get(name) ?? false,
      title,
    });
  }
  return result;
}

/** Обёртка над tmux-сессиями. */
export class SessionService {
  private readonly changeListeners = new Set<(change: SessionChange) => Promise<void>>();
  onChange(listener: (change: SessionChange) => Promise<void>): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }
  private async changed(change: SessionChange): Promise<void> {
    await Promise.all([...this.changeListeners].map(listener => listener(change)));
  }
  private readonly roots: string[];
  private readonly socketName?: string;
  /** Оболочка, через которую запускаются пресеты агентов (см. presetCommand). */
  private readonly shell?: string;
  private readonly prepareClaude?: PrepareClaude;
  private readonly bellCallbacks: Array<(session: string, task: string) => void> = [];
  private readonly prevBell = new Map<string, boolean>();
  /** Последняя задача сессии (текст из брайлевого заголовка) — для тела пуша. */
  private readonly lastTask = new Map<string, string>();
  /** Второй источник звонка для агентов, которые сами не звонят (opencode): «появился
   *  новый завершённый ход». Зовётся только для сессий без поднятого bell-флага. */
  private bellProbe?: (session: string, command: string) => Promise<boolean>;
  private timer?: ReturnType<typeof setInterval>;

  constructor(opts: { roots: string[]; socketName?: string; shell?: string; prepareClaude?: PrepareClaude }) {
    this.roots = opts.roots;
    this.socketName = opts.socketName;
    this.shell = 'shell' in opts ? opts.shell : loginShell();
    this.prepareClaude = opts.prepareClaude;
  }

  /** Запускает tmux с изолированным сокетом (если задан) и возвращает stdout. */
  private tmux(args: string[]): Promise<string> {
    return runTmux(args, { socketName: this.socketName });
  }

  async list(): Promise<SessionInfo[]> {
    let sessionsOut: string;
    try {
      sessionsOut = await this.tmux(['list-sessions', '-F', SESSION_FORMAT]);
    } catch (err) {
      if (isNoServerError(err)) return [];
      throw err;
    }
    let panesOut = '';
    try {
      panesOut = await this.tmux(['list-panes', '-a', '-F', PANE_FORMAT]);
    } catch (err) {
      if (!isNoServerError(err)) throw err;
    }
    // Сборочные сессии Gradle наружу не отдаём: иначе они полезли бы в дашборд,
    // в полосу вкладок и в поллинг звонков. Attach на них при этом работает —
    // WS-роут проверяет имя, а не список.
    return parseListOutput(sessionsOut, panesOut);
  }

  /** Все занятые имена на сокете. Нарочно сырой list-sessions, а не list(): тот прячет
   *  сборочные сессии Gradle (их имена тоже заняты) и зря дёргает list-panes.
   *  «No server running» — пустой список: самую первую сессию создают до старта сервера. */
  private async takenNames(): Promise<Set<string>> {
    try {
      return new Set(nonEmptyLines(await this.tmux(['list-sessions', '-F', NAME_ONLY_FORMAT])));
    } catch (err) {
      if (isNoServerError(err)) return new Set();
      throw err;
    }
  }

  /** Создаёт сессию и возвращает её фактическое имя. С `autoName` (имя не вводили, оно
   *  взято из каталога) занятое имя нумеруется: MyProject → MyProject1, MyProject2…;
   *  без него имя берётся как есть, и отказ tmux на дубле уходит наружу, как раньше. */
  async create(req: {
    name: string;
    root: string;
    dir: string;
    preset: SessionPreset;
    autoName?: boolean;
    createDir?: boolean;
    agentEvents?: boolean;
  }): Promise<{ name: string }> {
    if (!NAME_RE.test(req.name))
      throw new Error(`Invalid session name «${req.name}»: letters, digits, «_», «-» allowed, 1–40 characters`);
    if (!PRESETS.has(req.preset))
      throw new Error(`Invalid preset «${req.preset}»: expected one of ${SESSION_PRESETS.join(', ')}`);
    if (!this.roots.includes(req.root))
      throw new Error(`Unknown root «${req.root}»`);
    if (!DIR_RE.test(req.dir) || req.dir === '.' || req.dir === '..')
      throw new Error(`Invalid directory «${req.dir}»: expected a single subdirectory name without «/» or «..»`);

    const dirPath = path.join(req.root, req.dir);
    // Без recursive: существующий каталог, файл или ссылка — ошибка, а не
    // разрешение запустить процесс в неожиданном месте.
    if (req.createDir) await fsp.mkdir(dirPath);
    let isDir = false;
    try {
      isDir = (await fsp.stat(dirPath)).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new Error(`Directory «${req.dir}» not found in root ${req.root}`);

    // Пресет уже сверен с whitelist выше, поэтому произвольная команда сюда не пройдёт.
    // Codex overrides передаются как argv конкретного процесса: shell нет,
    // глобальный ~/.codex/config.toml не читается и не изменяется.
    const newSession = async (name: string) => {
      await this.launch(name, dirPath, req.preset, presetArgv(req.preset), req.agentEvents === true);
      await this.changed({ type: 'create', name });
    };

    try {
      if (!req.autoName) {
        await newSession(req.name);
        return { name: req.name };
      }

      const taken = await this.takenNames();
      for (let attempt = 0; attempt < DUPLICATE_RETRIES; attempt++) {
        const candidate = pickFreeName(req.name, taken);
        try {
          await newSession(candidate);
          return { name: candidate };
        } catch (err) {
          // Между чтением списка и new-session имя мог занять кто-то ещё (второе устройство,
          // `tm` в терминале): tmux отвечает «duplicate session» — считаем имя занятым и берём
          // следующий номер. Любая другая ошибка — не гонка, уходит наружу сразу.
          if (!isDuplicateSessionError(err)) throw err;
          taken.add(candidate);
        }
      }
      throw new Error(`Could not create session for «${req.name}»: name kept colliding after ${DUPLICATE_RETRIES} attempts`);
    } catch (err) {
      // rmdir удаляет только пустую папку; появившиеся файлы не трогаем.
      if (req.createDir) await fsp.rmdir(dirPath).catch(() => {});
      throw err;
    }
  }

  /** Параметры живой активной панели; argv чужого процесса здесь не читается. */
  async describeSaved(name: string, options: { paneMetadataOnly?: boolean } = {}): Promise<SavedSessionDescription> {
    const id = await this.sessionId(name);
    const out = (await this.tmux(['display-message', '-p', '-t', `${id}:`, SAVED_DESCRIPTION_FORMAT])).replace(/\n$/, '');
    const [session, created, server, pane, pid, cwd, command, tag, storedPreset, resumeId, events, hash, launchIdentity] = out.split('\t');
    if (session !== id || !/^\d+$/.test(created) || !/^\d+$/.test(server) || !/^%\d+$/.test(pane) || !/^\d+$/.test(pid) || !path.isAbsolute(cwd ?? '') || /[\x00-\x1f\x7f]/.test(cwd)) throw new Error('Invalid saved session description');
    const identity = `${server}:${session}:${created}:${pane}:${pid}`;
    const ownsLaunch = launchIdentity === identity;
    const observedPreset = commandPreset(command ?? '');
    // Старые сохранённые сессии имеют только опции уровня сессии. Автоснимок
    // читает их лишь у панели, для которой агент записал поколение при запуске.
    if (!ownsLaunch && (launchIdentity || options.paneMetadataOnly)) return { name, cwd, identity, preset: observedPreset };
    let preset = observedPreset;
    // Между new-session и exec в панели ещё может быть оболочка запуска.
    if (tag && preset === 'zsh' && PRESETS.has(storedPreset)) preset = storedPreset as SessionPreset;
    // Явный app/test launcher остаётся shell-пресетом; node/npm argv не сохраняется.
    if (tag && !preset && storedPreset === 'zsh') preset = 'zsh';
    const resume = { provider: storedPreset, id: resumeId };
    return { name, cwd, preset, identity, ...(ownsLaunch && { launchIdentity }),
      ...(tag ? { tag } : {}), ...(validResume(resume) ? { resume } : {}),
      ...(events === '1' ? { agentEvents: true } : {}), ...(hash ? { commandHash: hash } : {}) };
  }

  /** Внутренний запуск: вложенный путь проверяется realpath, resume всегда точный. */
  async startSaved(req: SavedSessionStart): Promise<{ name: string; reused: boolean; identity?: string }> {
    if (!NAME_RE.test(req.name) || !PRESETS.has(req.preset) || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,191}$/.test(req.tag)) throw new Error('Invalid saved session');
    if (!this.roots.includes(req.root) || !path.isAbsolute(req.root) || !workbenchSubpath(req.subpath)) throw new Error('Invalid saved directory');
    if (req.resume && (!validResume(req.resume) || req.resume.provider !== req.preset)) throw new Error('Invalid exact resume');
    if (req.command !== undefined && (req.preset !== 'zsh' || !req.command.trim() || req.command.length > 16_384 || req.command.includes('\0'))) throw new Error('Invalid explicit launcher command');
    const root = await fsp.realpath(req.root);
    const cwd = await fsp.realpath(path.resolve(root, req.subpath));
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await fsp.stat(cwd)).isDirectory()) throw new Error('Saved directory escapes configured root');
    let tagged = '';
    try { tagged = await this.tmux(['list-sessions', '-F', SAVED_TAG_FORMAT]); }
    catch (err) { if (!isNoServerError(err)) throw err; }
    for (const row of req.reuseTagged === false ? [] : nonEmptyLines(tagged)) {
      const at = row.lastIndexOf('\t');
      if (at < 0 || row.slice(at + 1) !== req.tag) continue;
      const d = await this.describeSaved(row.slice(0, at));
      if (await fsp.realpath(d.cwd) === cwd && d.preset === req.preset && (d.resume?.id ?? '') === (req.resume?.id ?? '') && (d.commandHash ?? '') === commandHash(req.command)) return { name: d.name, reused: true };
    }
    const taken = await this.takenNames();
    for (let attempt = 0; attempt < DUPLICATE_RETRIES; attempt++) {
      const name = pickFreeName(req.name, taken);
      const options = [
        ['@termhub_workbench_entry', req.tag], ['@termhub_saved_preset', req.preset],
        ['@termhub_saved_resume', req.resume?.id ?? ''], ['@termhub_saved_command', commandHash(req.command)],
      ];
      try {
        const argv = req.command ? [this.shell && path.isAbsolute(this.shell) && ARGV_SHELLS.has(path.basename(this.shell)) ? this.shell : '/bin/sh', '-lc', req.command] : presetArgv(req.preset, req.resume);
        const identity = await this.launch(name, cwd, req.preset, argv, req.agentEvents === true, options, req.command !== undefined);
        return { name, reused: false, ...(identity && { identity }) };
      } catch (err) { if (!isDuplicateSessionError(err)) throw err; taken.add(name); }
    }
    throw new Error('Saved session name kept colliding');
  }

  private async launch(name: string, cwd: string, preset: SessionPreset, command: string[], agentEvents: boolean, options: string[][] = [], explicitShell = false): Promise<string | undefined> {
    const hooks = preset === 'claude' && agentEvents ? await this.prepareClaude?.(name, cwd) : undefined;
    const argv = [...command, ...(hooks?.args ?? [])];
    const tail = argv.length ? (explicitShell ? argv : presetCommand(this.shell, argv)) : [];
    const flags = [...options, ...(hooks ? [['@termhub_agent_events', '1']] : [])];
    const args = ['new-session', '-d', '-s', name, '-c', cwd, ...tail];
    for (const [key, value] of flags) args.push(';', 'set-option', '-t', `=${name}:`, key, value);
    if (flags.length) {
      args.push(';', 'set-option', '-F', '-t', `=${name}:`, '@termhub_saved_generation', GENERATION_FORMAT);
      args.push(';', 'display-message', '-p', '-t', `=${name}:`, GENERATION_FORMAT);
    }
    let output: string;
    try { output = await this.tmux(args); }
    catch (err) { await hooks?.dispose?.().catch(() => {}); throw err; }
    try { await hooks?.activate?.(); }
    catch (err) {
      await hooks?.dispose?.().catch(() => {});
      // Сессия уже запущена: отказ hooks не превращается в повторный запуск.
      console.warn(`session ${name}: activity hooks unavailable: ${(err as Error).message}`);
    }
    return generation(output);
  }

  private async sessionId(name: string): Promise<string> {
    if (!isExistingSessionName(name)) throw new Error('Invalid session name');
    return findSessionId(await this.tmux(['list-sessions', '-F', SESSION_ID_FORMAT]), name);
  }

  /** display-message и изменение адресуют один ID в одной очереди команд tmux. */
  private async changeSession(id: string, command: string[]): Promise<string | undefined> {
    const args = this.changeListeners.size
      ? ['display-message', '-p', '-t', id + ':', GENERATION_FORMAT, ';', ...command]
      : command;
    return generation(await this.tmux(args));
  }

  async kill(name: string): Promise<void> {
    const id = await this.sessionId(name);
    const identity = await this.changeSession(id, ['kill-session', '-t', id]);
    await this.changed({ type: 'kill', name, identity });
  }

  async rename(oldName: string, newName: string): Promise<void> {
    if (!isExistingSessionName(newName) || newName.includes('\\')) throw new Error('Invalid session name: empty names, controls and backslashes are not supported');
    // rename-session разворачивает tmux-форматы: экранируем # в буквальном имени.
    const id = await this.sessionId(oldName);
    const identity = await this.changeSession(id, ['rename-session', '-t', id, '--', literalTmuxName(newName)]);
    await this.changed({ type: 'rename', name: oldName, newName, identity });
  }

  async dirs(): Promise<{ root: string; dirs: string[] }[]> {
    const result: { root: string; dirs: string[] }[] = [];
    for (const root of this.roots) {
      let dirs: string[] = [];
      try {
        const entries = await fsp.readdir(root, { withFileTypes: true });
        dirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .map((e) => e.name)
          .sort();
      } catch (err) {
        // Только «каталога нет» (ENOENT) — легитимно пустой список. Прочие ошибки
        // (EACCES, ENOTDIR …) не маскируем под «нет каталога», а пробрасываем.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        dirs = [];
      }
      result.push({ root, dirs });
    }
    return result;
  }

  /** Подписка на колокольчик: cb вызывается при переходе bell false→true у сессии. */
  onBell(cb: (session: string, task: string) => void): void {
    this.bellCallbacks.push(cb);
  }

  /** Второй источник звонка (для агентов, которые сами bell не поднимают). */
  setBellProbe(probe: (session: string, command: string) => Promise<boolean>): void {
    this.bellProbe = probe;
  }

  startPolling(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pollBell(), POLL_INTERVAL_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stopPolling(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Один цикл поллинга: эмитит колокольчики по переходу false→true. */
  private async pollBell(): Promise<void> {
    let sessions: SessionInfo[];
    try {
      sessions = await this.list();
    } catch {
      return;
    }
    const seen = new Set<string>();
    for (const s of sessions) {
      seen.add(s.name);
      // Пока сессия работает — запоминаем задачу из заголовка для тела пуша.
      // Индикатор срезаем тем же общим правилом, что и веб: захардкоженный глиф
      // тут уже переживал смену спиннера в Claude Code и оставлял его в тексте.
      if (sessionWorking(s.title)) {
        const task = sessionTitleText(s.title);
        if (task) this.lastTask.set(s.name, task);
      }
      const prev = this.prevBell.get(s.name) ?? false;
      if (!s.bell && this.bellProbe) {
        // Агенты, которые сами не звонят (opencode): звонок — новый завершённый ход.
        let hit = false;
        try {
          hit = await this.bellProbe(s.name, s.command);
        } catch {
          hit = false;
        }
        if (hit) {
          // Поднимаем настоящий tmux-флаг окна: список отдаёт его вебу, а сбросит его
          // сам tmux, когда пользователь откроет сессию (как обычный звонок).
          await runTmux(['set-window-option', '-t', `=${s.name}:`, 'window_bell_flag', 'on'], {
            socketName: this.socketName,
          }).catch(() => undefined);
          const task =
            this.lastTask.get(s.name) ?? (sessionManaged(s.title) ? sessionTitleText(s.title) : '');
          for (const cb of this.bellCallbacks) cb(s.name, task);
          this.prevBell.set(s.name, true);
          continue;
        }
      }
      if (s.bell && !prev) {
        // Название беседы: запомненное за работой, а нет его — то, что стоит за индикатором
        // сейчас. Claude Code 2.1.322+ держит «✳» и во время работы, «работающим» заголовок
        // его не называет никогда, и запомненного у него не бывает. Заголовок без
        // индикатора (имя хоста у оболочки) названием беседы не считается.
        const task =
          this.lastTask.get(s.name) ?? (sessionManaged(s.title) ? sessionTitleText(s.title) : '');
        for (const cb of this.bellCallbacks) cb(s.name, task);
      }
      this.prevBell.set(s.name, s.bell);
    }
    for (const name of [...this.prevBell.keys()])
      if (!seen.has(name)) {
        this.prevBell.delete(name);
        this.lastTask.delete(name);
      }
  }
}

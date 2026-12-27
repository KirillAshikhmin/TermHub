// Определитель «панель tmux → файлы транскрипта агента»: по адресу панели отвечает,
// какой агент в ней работает и где лежат файлы его беседы. Содержимое транскриптов не
// читается — только первая строка rollout'а Codex, в которой лежит признак корневого
// потока. Ни ленты, ни интерфейса здесь нет: это первый из трёх шагов.
//
// Способа четыре, общего у них — только форма ответа:
//   Claude — реестр ~/.claude/sessions/<pid>.json, поле `tmux` = адрес панели;
//   Codex  — название потока в панели и базе, файлы клиента либо общего демона;
//   opencode — беседа каталога панели в общей базе (`opencodeThread`);
//   Claude, подключённый клиентом, — идентификатор сессии в аргументах этого клиента.
// Рабочий каталог сам по себе не различает сессии. У общего демона Codex при нескольких
// клиентах в каталоге ждём однозначного названия потока, оставляя доступ к вводу в панель.
//
// Цепочки файлов здесь нет намеренно (D01). На живых данных 13.09.2026 проверено, что
// продолжение и форк сессии Claude КОПИРУЮТ прежнюю беседу в новый файл: у пары
// d2d64e42… → 353d6219… первые метки времени совпадают до миллисекунды. Связка при этом
// записана только в ПРЕЖНЕМ файле (`continued-in`, указывает вперёд), в новом о родителе
// нет ничего. Значит текущий файл и есть вся беседа, а пара «прежний плюс текущий» —
// дубль истории, который читателю пришлось бы разбирать. Поэтому `files` — список из
// одного файла текущей сессии.
//
// Беседу по аргументам процесса выбирают ровно в одном месте (`claudeAttached`) и ровно для
// одного случая: в панели сидит клиент `claude attach <id>`, а сам агент работает фоновым
// процессом, у записи которого поля `tmux` нет вовсе. Связывает их только идентификатор
// сессии в аргументах клиента. В остальных местах аргументы говорят лишь, ЧТО за программа
// запущена (daemon Codex, клиент opencode), но не какую беседу она ведёт.
//
// Дюжина панелей опрашивается подряд, поэтому общие источники берутся снимком на секунду:
// один обход реестра, один вызов ps и один list-panes на весь обход, а не на панель.

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionTitleText } from '@termhub/protocol';

import { readCodexThreads, type CodexThreadRow } from './codex-state.js';
import { isSchemaError, opencodeDbExists, opencodeDbPath, openOpencodeDb } from './opencode-db.js';
import { isExistingSessionName } from './sessions.js';
import { runTmux, isNoServerError } from './tmux-run.js';
import type { ResumeDescriptor } from '@termhub/protocol/workbench';
import { validResume } from './workbench-request.js';

const exec = promisify(execFile);

export type AgentKind = 'claude' | 'codex' | 'opencode';

/** Причина отказа. Пустой результат вместо причины не отдаётся никогда. */
export type FailureReason =
  /** В панели нет агента, пишущего транскрипт (голая оболочка, vim, чужая программа). */
  | 'no-agent'
  /** Агент есть, но его данные не в том виде, который мы понимаем. */
  | 'unknown-format'
  /** Агент найден, а транскрипта на диске ещё нет: беседу не начинали либо она пишется не
   *  под тем рабочим каталогом, который записан в реестре. Формат тут знаком — отличать
   *  это от `unknown-format` нужно, чтобы экран ленты сказал «беседа пуста», а не «формат
   *  не разобран»: на живых данных так выглядит запущенная и ни разу не спрошенная сессия. */
  | 'no-transcript'
  /** Клиент этой панели подтверждён, но журнал общего демона пока неоднозначен. */
  | 'transcript-pending'
  /** Посмотреть не удалось: права, недоступный обход открытых файлов, сбой инструмента —
   *  или панели, про которую спрашивают, на сокете tmux уже нет. */
  | 'lookup-failed';

export interface TranscriptChain {
  ok: true;
  agent: AgentKind;
  /** Файлы беседы от самого раннего к текущему; сейчас — ровно один, текущий. */
  files: string[];
  /** Точный ID из проверенного реестра/metadata; имя файла не служит его источником. */
  resume?: ResumeDescriptor;
  /** Беседа внутри файла — только у opencode: его база держит все беседы разом, и файл
   *  без идентификатора беседы ничего не называет. */
  session?: string;
  /** Содержит ли файл беседу целиком. У Claude — всегда да: продолжение и форк копируют
   *  прежнюю беседу в новый файл (D01). У Codex — да, если у корневого потока нет
   *  `forked_from_id`: поле в формате есть (в живых данных владельца оно у 51 вложенного
   *  потока из 248 и ни у одного из 80 корневых), и с ним начало осталось в другом файле. */
  complete: boolean;
  /** Работает ли в панели тот процесс, который это писал. У Claude проверяется на каждом
   *  ответе по свежей таблице процессов, поэтому false там означает «запись реестра пережила
   *  своего агента»: файл верен, а панель занята уже чем-то другим. У Codex это состояние НА
   *  МОМЕНТ ОБХОДА и не старше срока кэша: pid оболочки не меняется ни когда агент в ней
   *  стартует, ни когда выходит, так что перепроверка стоила бы ровно того обхода, ради
   *  которого кэш и заведён. */
  live: boolean;
}

export interface TranscriptFailure {
  ok: false;
  reason: FailureReason;
  /** Человекочитаемая причина: уходит в лог и на экран следующего этапа. */
  detail: string;
  /** Клиент подтверждён по процессу панели, но файла ещё нет (`no-transcript`) или
   *  общий демон Codex не позволяет выбрать его однозначно (`transcript-pending`).
   *  При сбое самого обхода агент не выставляется. */
  agent?: AgentKind;
}

export type TranscriptResult = TranscriptChain | TranscriptFailure;

/** Строка таблицы процессов: сам процесс, его родитель и время старта (локальная зона). */
export interface ProcessRow {
  pid: number;
  ppid: number;
  startedAt: Date;
  /** Командная строка целиком — нужна единственному случаю, клиенту `claude attach`
   *  в панели (`claudeAttached`). Источник вправе её не отдавать. */
  args?: string;
}

/** Источники данных — единственный шов для тестов: реестр и файлы читаются через них,
 *  внешние программы (ps, tmux, lsof) тоже вызываются только отсюда. Три источника из
 *  пяти отдают всё разом: на дюжине панелей это постоянное число запусков. */
export interface TranscriptSources {
  /** Домашний каталог: корень каталогов обоих агентов. */
  home: string;
  /** Сокет tmux рабочих сессий (в проде — config.TMUX_SOCKET). */
  socketName?: string;
  /** Имена файлов каталога; нет каталога — пустой список, прочие ошибки наружу. */
  readDir(dir: string): Promise<string[]>;
  /** Начало файла: транскрипты весят мегабайты, целиком их не читаем. */
  readHead(file: string, maxBytes: number): Promise<string>;
  /** Есть ли такой обычный файл. */
  isFile(file: string): Promise<boolean>;
  /** Все процессы разом. Сбой опроса — исключение, а не пустая таблица: «процесса нет» и
   *  «посмотреть не удалось» — разные ответы. */
  processTable(): Promise<ProcessRow[]>;
  /** Адрес панели → pid запущенного в ней процесса, для всех панелей разом. */
  panePids(): Promise<Map<string, number>>;
  /** Пути файлов, открытых этими процессами. */
  openFiles(pids: number[]): Promise<string[]>;
  processCwd(pid: number): Promise<string | undefined>;
  /** Путь исполняемого файла процесса; процесса уже нет или он чужой — undefined. */
  executable(pid: number): Promise<string | undefined>;
  /** Корневые неархивные беседы opencode с этим рабочим каталогом. Базы нет — пустой
   *  список, схема незнакома — null. */
  opencodeSessions(db: string, directory: string): Promise<OpencodeSession[] | null>;
  /** Заголовок панели (`pane_title`): клиент Codex пишет в него название своего потока. */
  paneTitle(pane: string): Promise<string | undefined>;
  /** Корневые неархивные потоки Codex с этим рабочим каталогом (codex-state). Базы нет —
   *  пустой список, схема незнакома — null. */
  codexThreads(cwd: string): Promise<CodexThreadRow[] | null>;
}

/** Беседа opencode глазами определителя: когда её трогали последней и отпочкована ли она. */
export interface OpencodeSession {
  id: string;
  /** Последняя активность, epoch ms: позднейшее из «обновлена» и «открыта». */
  active: number;
  /** Отпочкована от другой беседы (`fork_session_id`): начало могло остаться там. */
  forked: boolean;
}

/** Хвост адреса панели: «:@окно.%панель». Имя сессии перед ним проверяет общее с sessions.ts
 *  правило (там же оно применяется к гостевым ссылкам и WS-апгрейду): своя регулярка здесь
 *  уже разошлась с ним на дефисе и отвечала «формат незнаком» на живом имени сессии. */
const PANE_TAIL_RE = /^(.*):@\d+\.%\d+$/;
/** Идентификатор сессии Claude: из него получается имя файла, поэтому проверяем строго —
 *  это и есть защита от пути наружу, собранного по чужой записи реестра. */
const SESSION_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
/** Аргумент клиента, похожий на начало идентификатора сессии: `claude attach 353d6219`.
 *  Восьми знаков достаточно, чтобы случайное совпадение с чужим аргументом стало
 *  невероятным; аргумент короче мы просто не берём — угадывать по нему сессию опаснее,
 *  чем ответить «агента нет». */
const ATTACH_ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
/** Формат list-panes: адрес панели ровно в том виде, в каком его пишет в реестр Claude. */
const PANE_PID_FORMAT = '#{session_name}:#{window_id}.#{pane_id}\t#{pane_pid}';

const CLAUDE_REGISTRY_DIR = '.claude/sessions';
const CLAUDE_PROJECTS_DIR = '.claude/projects';
/** Каталог rollout-файлов Codex под домом: год/месяц/день. Знает его только этот модуль —
 *  и цепочка файлов ленты, которой он отдан отсюда же. */
export const CODEX_SESSIONS_DIR = '.codex/sessions';

/** Сколько читаем от файла: запись реестра — сотни байт, первая строка rollout'а — десятки КиБ. */
export const HEAD_BYTES = 64 * 1024;
const EXEC_TIMEOUT_MS = 3000;
/** Обход открытых файлов мерялся 14.09.2026 на дюжине живых панелей (машина под нагрузкой,
 *  одиннадцать работающих агентов): холодный — от 0,05 до 1,5 с на панель, повторный — от
 *  0,05 до 0,18 с. Срок взят примерно втрое от худшей измеренной панели. */
const LSOF_TIMEOUT_MS = 5000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
/** На Linux открытые файлы и каталог процесса читаются из /proc, а не через lsof: в зависимостях
 *  агента lsof нет, на минимальном сервере его не ставят, и без него определитель слеп целиком. */
const ON_LINUX = process.platform === 'linux';
/** Допуск при сверке времён старта: обе стороны округляют до секунды. */
const START_TOLERANCE_MS = 2000;
/** Сколько живёт снимок общих источников: обход дюжины панелей укладывается в него целиком,
 *  а свежесть теряется не больше чем на секунду. */
const SNAPSHOT_TTL_MS = 1000;
/** Срок записи кэша обхода Codex. Числа из замера тут нет: замерена только цена обхода —
 *  дюжина панелей вхолодную обходится за 4,3 с, повторно за 1,2 с (замер 14.09.2026). Срок взят чуть больше
 *  периода, с которым веб опрашивает сессии (три секунды): короче — и каждый опрос платил
 *  бы полный обход, ради которого кэш и заведён; длиннее — и запуск агента в оболочке
 *  замечался бы на столько же позже, ведь pid оболочки при этом не меняется. Станет опрос
 *  чаще — срок по-прежнему его накрывает; станет реже срока — кэш перестанет помогать
 *  вовсе, и поднимать надо будет не это число наугад, а срок до периода опроса. */
const CODEX_CACHE_TTL_MS = 5000;
/** Сколько помнится «Codex есть, беседы ещё нет»: файл появляется с первым сообщением. */
const CODEX_FRESH_TTL_MS = 1500;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

interface ClaudeEntry {
  pid: number;
  sessionId: string;
  cwd: string;
  procStart?: string;
  startedAt: number;
}

/** Записи реестра про одну панель: годные и признак «была запись, да не разобралась». */
interface PaneRecords {
  entries: ClaudeEntry[];
  malformed: boolean;
}

/** Реестр Claude одним снимком: записи с адресом панели разложены по панелям, а `all` —
 *  все разобранные записи, включая те, у кого адреса панели нет (фоновые сессии). */
interface Registry {
  byPane: Map<string, PaneRecords>;
  all: ClaudeEntry[];
}

/** Что реестр знает про панель: живой агент, запись без процесса и битая запись. */
interface ClaudeCandidates {
  alive?: ClaudeEntry;
  stale?: ClaudeEntry;
  malformed: boolean;
}

interface Snapshot {
  /** Момент, с которого считается срок: выставляется, когда очередное чтение ЗАВЕРШИЛОСЬ,
   *  а не когда снимок создан, — иначе источник медленнее срока устаревал бы на лету. */
  at: number;
  /** Сколько чтений этого снимка ещё идёт: пока их больше нуля, снимок не ротируется. */
  pending: number;
  /** Чей это снимок: с другими источниками он недействителен, даже пока не истёк. */
  owner?: TranscriptSources;
  registry?: Promise<Registry>;
  processes?: Promise<Map<number, ProcessRow>>;
  panes?: Promise<Map<string, number>>;
}

/** Кэш дорогого обхода Codex: на панель, ключ — pid и время его старта. Срок обязателен:
 *  оболочка сохраняет свой pid, когда внутри неё запускают агента, поэтому ключ на такую
 *  подмену не реагирует и ответ «агента нет» иначе жил бы до полной очистки. */
const codexCache = new Map<string, { key: string; until: number; value: TranscriptResult | undefined }>();
let snapshot: Snapshot = { at: 0, pending: 0 };

function fail(reason: FailureReason, detail: string): TranscriptFailure {
  return { ok: false, reason, detail };
}

function found(agent: AgentKind, file: string, complete: boolean, live: boolean, resumeId?: string): TranscriptChain {
  const resume = { provider: agent, id: resumeId };
  return { ok: true, agent, files: [file], complete, live, ...(live && validResume(resume) ? { resume } : {}) };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Стандартные источники: настоящие файловая система, ps, tmux и lsof (на Linux — /proc). */
function withDefaults(over?: Partial<TranscriptSources>): TranscriptSources {
  const home = over?.home ?? os.homedir();
  const socketName = over?.socketName;
  return {
    home,
    socketName,
    readDir: over?.readDir ?? defaultReadDir,
    readHead: over?.readHead ?? defaultReadHead,
    isFile: over?.isFile ?? defaultIsFile,
    processTable: over?.processTable ?? defaultProcessTable,
    panePids: over?.panePids ?? panePidsFor(socketName),
    openFiles: over?.openFiles ?? (ON_LINUX ? procOpenFiles : defaultOpenFiles),
    processCwd: over?.processCwd ?? (ON_LINUX ? procCwd : defaultProcessCwd),
    executable: over?.executable ?? (ON_LINUX ? procExecutable : defaultExecutable),
    opencodeSessions: over?.opencodeSessions ?? defaultOpencodeSessions,
    paneTitle: over?.paneTitle ?? ((pane) => defaultPaneTitle(pane, socketName)),
    codexThreads: over?.codexThreads ?? ((cwd) => readCodexThreads(home, cwd)),
  };
}

async function defaultReadDir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch (err) {
    // Каталога агента может не быть вовсе — это «агента нет», а не сбой. Остальное
    // (в том числе EACCES) уходит наружу и станет «определить не удалось».
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function defaultReadHead(file: string, maxBytes: number): Promise<string> {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function defaultIsFile(file: string): Promise<boolean> {
  try {
    return (await fsp.stat(file)).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Вся таблица процессов одним вызовом: pid, родитель, время старта и командная строка.
 *  Аргументы идут последним полем именно потому, что они одни могут содержать пробелы.
 *  Любая ошибка ps — сбой обхода и уходит наверх; пустой таблицы от живой системы не бывает. */
async function defaultProcessTable(): Promise<ProcessRow[]> {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,lstart=,args='], {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    // Время старта ps macOS печатает по локали: под русской это «четверг, 29 октября 2026 г.»,
    // и разбор терял бы каждую строку. Агент, запущенный из терминала, локаль наследует.
    env: { ...process.env, LC_ALL: 'C' },
  });
  const rows: ProcessRow[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s?(.*)$/.exec(line);
    if (!m) continue;
    const parts = parseStamp(m[3]);
    if (!parts) continue;
    // ps печатает время в локальной зоне — собираем момент по локальному календарю.
    const args = m[4].trim();
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      startedAt: new Date(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second),
      args: args.length > 0 ? args : undefined,
    });
  }
  return rows;
}

/** Обёртка list-panes на конкретный сокет — одна и та же при каждом вызове: снимок
 *  сравнивает источники по функциям, и новая обёртка обнуляла бы его каждый раз. */
const panePidsBySocket = new Map<string, () => Promise<Map<string, number>>>();

function panePidsFor(socketName?: string): () => Promise<Map<string, number>> {
  const key = socketName ?? '';
  let fn = panePidsBySocket.get(key);
  if (!fn) {
    fn = () => defaultPanePids(socketName);
    panePidsBySocket.set(key, fn);
  }
  return fn;
}

async function defaultPanePids(socketName?: string): Promise<Map<string, number>> {
  let stdout: string;
  try {
    stdout = await runTmux(['list-panes', '-a', '-F', PANE_PID_FORMAT], { socketName, timeoutMs: EXEC_TIMEOUT_MS });
  } catch (err) {
    // Сервера tmux может не быть вовсе — тогда панелей нет; прочее — сбой обхода.
    if (isNoServerError(err)) return new Map();
    throw err;
  }
  const panes = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const tab = line.lastIndexOf('\t');
    if (tab < 0) continue;
    const pid = Number(line.slice(tab + 1).trim());
    if (Number.isInteger(pid) && pid > 0) panes.set(line.slice(0, tab), pid);
  }
  return panes;
}

async function defaultProcessCwd(pid: number): Promise<string | undefined> {
  const { stdout } = await exec('lsof', ['-w', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
    encoding: 'utf8', timeout: LSOF_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER,
  });
  return stdout.split('\n').find((line) => line.startsWith('n/'))?.slice(1);
}

/** Процесса нет или он чужой: смотреть нечего, и это не сбой обхода. */
function goneOrForeign(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM';
}

/** Linux: открытые файлы — ссылки `/proc/<pid>/fd/*`. Своих процессов хватает: чужие пропускаются
 *  так же, как их молча пропускает lsof. */
export async function procOpenFiles(pids: number[], root = '/proc'): Promise<string[]> {
  const out: string[] = [];
  for (const pid of pids) {
    const dir = path.join(root, String(pid), 'fd');
    let fds: string[];
    try {
      fds = await fsp.readdir(dir);
    } catch (err) {
      if (goneOrForeign(err)) continue;
      throw err;
    }
    for (const fd of fds) {
      try {
        out.push(await fsp.readlink(path.join(dir, fd)));
      } catch (err) {
        // Дескриптор закрылся между чтением каталога и ссылки.
        if (!goneOrForeign(err)) throw err;
      }
    }
  }
  return out;
}

/** Linux: рабочий каталог — ссылка `/proc/<pid>/cwd`. */
export async function procCwd(pid: number, root = '/proc'): Promise<string | undefined> {
  try {
    return await fsp.readlink(path.join(root, String(pid), 'cwd'));
  } catch (err) {
    if (goneOrForeign(err)) return undefined;
    throw err;
  }
}

/** Linux: исполняемый файл — ссылка `/proc/<pid>/exe`. */
export async function procExecutable(pid: number, root = '/proc'): Promise<string | undefined> {
  try {
    return await fsp.readlink(path.join(root, String(pid), 'exe'));
  } catch (err) {
    if (goneOrForeign(err)) return undefined;
    throw err;
  }
}

/** macOS: исполняемый файл — первая запись `txt` в открытых файлах процесса (за ней идут
 *  загрузчик и библиотеки). */
async function defaultExecutable(pid: number): Promise<string | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await exec('lsof', ['-w', '-a', '-p', String(pid), '-d', 'txt', '-Fn'], {
      encoding: 'utf8',
      timeout: LSOF_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
    }));
  } catch (err) {
    // Код 1 — процесса уже нет: смотреть нечего, и это не сбой обхода.
    if ((err as { code?: unknown }).code === 1) return undefined;
    throw err;
  }
  return stdout.split('\n').find((line) => line.startsWith('n/'))?.slice(1);
}

async function defaultOpenFiles(pids: number[]): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await exec('lsof', ['-w', '-p', pids.join(','), '-F', 'n'], {
      encoding: 'utf8',
      timeout: LSOF_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
    }));
  } catch (err) {
    // lsof отвечает кодом 1, если часть pid уже умерла, — остальное он при этом печатает.
    const e = err as { stdout?: unknown; code?: unknown };
    if (typeof e.stdout === 'string') stdout = e.stdout;
    else if (e.code === 1) stdout = '';
    else throw err;
  }
  return stdout
    .split('\n')
    .filter((l) => l.startsWith('n/'))
    .map((l) => l.slice(1));
}

const OPENCODE_SESSIONS_SQL =
  'SELECT id, time_updated AS updated, time_viewed AS viewed, fork_session_id AS fork FROM session_v2 ' +
  'WHERE directory = ? AND parent_id IS NULL AND time_archived IS NULL';

/** Беседы подагентов (`parent_id`) и архивные в ленту панели не годятся: панель показывает
 *  беседу, которую ведёт человек. */
async function defaultOpencodeSessions(db: string, directory: string): Promise<OpencodeSession[] | null> {
  if (!(await opencodeDbExists(db))) return [];
  const conn = await openOpencodeDb(db);
  try {
    const rows = conn.prepare(OPENCODE_SESSIONS_SQL).all(directory);
    const out: OpencodeSession[] = [];
    for (const r of rows) {
      if (typeof r.id !== 'string') continue;
      const updated = typeof r.updated === 'number' ? r.updated : 0;
      const viewed = typeof r.viewed === 'number' ? r.viewed : 0;
      out.push({ id: r.id, active: Math.max(updated, viewed), forked: typeof r.fork === 'string' && r.fork.length > 0 });
    }
    return out;
  } catch (err) {
    if (isSchemaError(err)) return null;
    throw err;
  } finally {
    conn.close();
  }
}

interface Stamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Разбирает «Thu Sep  3 14:17:47 2026» на части. День недели не смотрим: в реестре он
 *  от UTC-даты и после сдвига зоны с локальной не совпадает (замер на живых данных:
 *  pid 47778 — «Sat Sep 12 22:47:27» в реестре против «Sun Sep 13 01:47:27» у ps). */
function parseStamp(text: string): Stamp | undefined {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text.trim());
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return undefined;
  return {
    year: Number(m[6]),
    month,
    day: Number(m[2]),
    hour: Number(m[3]),
    minute: Number(m[4]),
    second: Number(m[5]),
  };
}

/** Тот ли это процесс: `procStart` реестра записан в UTC, а момент старта от ps собран по
 *  локальному календарю. Сравниваем моменты, а не строки, — иначе запись пережившей pid
 *  чужой сессии проходила бы проверку ровно на величину смещения зоны. */
function sameStart(procStart: string, startedAt: Date): boolean {
  const parts = parseStamp(procStart);
  if (!parts) return false;
  const registry = Date.UTC(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
  return Math.abs(registry - startedAt.getTime()) <= START_TOLERANCE_MS;
}

/** Каталог транскриптов Claude для рабочего каталога сессии: каждый символ вне [A-Za-z0-9]
 *  заменён дефисом (проверено на живых именах: «/Users/u/GitHub/Sprut.Hub_Tools» лежит в
 *  «-Users-u-GitHub-Sprut-Hub-Tools»). */
function encodeCwd(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Лежит ли путь внутри каталога агента. Проверка лексическая: путь, пришедший снаружи,
 *  мы к файловой системе не подносим вовсе. */
function withinDir(file: string, dir: string): boolean {
  return path.resolve(file).startsWith(dir + path.sep);
}

function validPane(pane: string): boolean {
  const m = PANE_TAIL_RE.exec(pane);
  return m !== null && isExistingSessionName(m[1]);
}

/** Снимок общих источников: живёт SNAPSHOT_TTL_MS, поэтому обход дюжины панелей стоит
 *  одного чтения реестра, одного ps и одного list-panes. Берётся один раз на вызов resolve
 *  и дальше передаётся вниз: иначе реестр приезжал бы из одного снимка, а таблица процессов
 *  из следующего. Пока по снимку идут чтения, он не ротируется — медленный источник не
 *  должен превращать один обход в два. Снимок привязан к набору источников: пришли другие —
 *  прежние данные к ним отношения не имеют. */
function fresh(src: TranscriptSources): Snapshot {
  const now = Date.now();
  const expired = snapshot.pending === 0 && now - snapshot.at > SNAPSHOT_TTL_MS;
  if (expired || !sameSources(snapshot.owner, src)) snapshot = { at: now, pending: 0, owner: src };
  return snapshot;
}

/** Отмечает чтение снимка: срок начинает течь с его завершения. */
function track<T>(snap: Snapshot, read: Promise<T>): Promise<T> {
  snap.pending++;
  return read.finally(() => {
    snap.pending--;
    snap.at = Date.now();
  });
}

/** Те же ли это источники: сравниваем сами функции, а не объект-обёртку — её withDefaults
 *  собирает заново на каждый вызов, а функции при одних и тех же подменах те же самые. */
function sameSources(a: TranscriptSources | undefined, b: TranscriptSources): boolean {
  return (
    a !== undefined &&
    a.home === b.home &&
    a.socketName === b.socketName &&
    a.readDir === b.readDir &&
    a.readHead === b.readHead &&
    a.isFile === b.isFile &&
    a.processTable === b.processTable &&
    a.panePids === b.panePids &&
    a.openFiles === b.openFiles &&
    a.processCwd === b.processCwd &&
    a.opencodeSessions === b.opencodeSessions
  );
}

function registryOf(snap: Snapshot, src: TranscriptSources): Promise<Registry> {
  return (snap.registry ??= track(snap, readRegistry(src)));
}

function processesOf(snap: Snapshot, src: TranscriptSources): Promise<Map<number, ProcessRow>> {
  return (snap.processes ??= track(
    snap,
    src.processTable().then((rows) => new Map(rows.map((r) => [r.pid, r]))),
  ));
}

function panesOf(snap: Snapshot, src: TranscriptSources): Promise<Map<string, number>> {
  return (snap.panes ??= track(
    snap,
    src.panePids().then((panes) => {
    // Панель исчезает вместе с сессией, и её запись в кэше больше никогда не понадобится.
      for (const pane of [...codexCache.keys()]) if (!panes.has(pane)) codexCache.delete(pane);
      return panes;
    }),
  ));
}

/** Разбирает запись реестра: поля сессии и, если он есть, адрес панели. undefined — запись
 *  не разобралась и приписать её некуда, 'malformed' — адрес панели есть, а полей нет или
 *  они не те. Записи без адреса панели тоже нужны: так выглядит фоновая сессия, к которой
 *  подключаются клиентом (`kind: "bg"` — поля `tmux` у неё нет вовсе). */
function registryRecord(json: string): { pane?: string; entry: ClaudeEntry | 'malformed' } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const { tmux, pid, sessionId, cwd } = rec;
  const pane = typeof tmux === 'string' && tmux.length > 0 ? tmux : undefined;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
    return pane === undefined ? undefined : { pane, entry: 'malformed' };
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId))
    return pane === undefined ? undefined : { pane, entry: 'malformed' };
  if (typeof cwd !== 'string' || !cwd.startsWith('/'))
    return pane === undefined ? undefined : { pane, entry: 'malformed' };
  return {
    pane,
    entry: {
      pid,
      sessionId,
      cwd,
      procStart: typeof rec.procStart === 'string' ? rec.procStart : undefined,
      startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : 0,
    },
  };
}

/** Весь реестр Claude за один обход: панель → её записи и, отдельно, все разобранные
 *  записи подряд — по ним ищется сессия, к которой подключён клиент в панели. */
async function readRegistry(src: TranscriptSources): Promise<Registry> {
  const dir = path.join(src.home, CLAUDE_REGISTRY_DIR);
  const byPane = new Map<string, PaneRecords>();
  const all: ClaudeEntry[] = [];
  for (const name of await src.readDir(dir)) {
    if (!name.endsWith('.json')) continue;
    let body: string;
    try {
      body = await src.readHead(path.join(dir, name), HEAD_BYTES);
    } catch (err) {
      // Реестр самоочищается: запись могла исчезнуть между чтением каталога и файла.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const parsed = registryRecord(body);
    if (!parsed) continue;
    if (parsed.entry !== 'malformed') all.push(parsed.entry);
    if (parsed.pane === undefined) continue;
    const slot = byPane.get(parsed.pane) ?? { entries: [], malformed: false };
    if (parsed.entry === 'malformed') slot.malformed = true;
    else slot.entries.push(parsed.entry);
    byPane.set(parsed.pane, slot);
  }
  return { byPane, all };
}

/** Кандидаты из реестра Claude: живой агент панели и, отдельно, запись, пережившая свой
 *  процесс. Разделены намеренно — модуль отвечает, какой агент в панели РАБОТАЕТ, а
 *  мёртвая запись подошла бы разве что за неимением живого. Внутри каждой группы
 *  выигрывает более поздняя запись. */
async function claudeCandidates(
  pane: string,
  snap: Snapshot,
  src: TranscriptSources,
): Promise<ClaudeCandidates | undefined> {
  const slot = (await registryOf(snap, src)).byPane.get(pane);
  if (!slot) return undefined;
  const processes = await processesOf(snap, src);
  let alive: ClaudeEntry | undefined;
  let stale: ClaudeEntry | undefined;
  let malformed = slot.malformed;
  for (const entry of slot.entries) {
    const row = processes.get(entry.pid);
    if (!row) {
      // Агент завершился — запись ещё жива и путь в ней верен.
      if (!stale || entry.startedAt > stale.startedAt) stale = entry;
      continue;
    }
    // Живой процесс без времени старта отличить от переиспользовавшего pid нечем:
    // такую запись не берём и говорим про формат, а не про отсутствие агента.
    if (!entry.procStart) {
      malformed = true;
      continue;
    }
    if (!sameStart(entry.procStart, row.startedAt)) continue;
    if (!alive || entry.startedAt > alive.startedAt) alive = entry;
  }
  return { alive, stale, malformed };
}

/** Годится ли запись, пережившая своего агента. Мёртвый процесс сверить не с чем, поэтому
 *  сверяем панель: запись живёт дольше своего процесса, а адрес вида «SprutApp:@0.%0»
 *  достаётся новому серверу tmux с первой же его сессии. Панель, которая моложе записи,
 *  к этой беседе отношения не имеет, а панели, которой уже нет, отвечать нечем. Запись без
 *  времени старта не проходит: сверить нечем. */
async function staleFits(
  pane: string,
  entry: ClaudeEntry,
  snap: Snapshot,
  src: TranscriptSources,
): Promise<boolean> {
  const pid = (await panesOf(snap, src)).get(pane);
  if (pid === undefined) return false;
  const row = (await processesOf(snap, src)).get(pid);
  const parts = entry.procStart ? parseStamp(entry.procStart) : undefined;
  if (!row || !parts) return false;
  const agentStart = Date.UTC(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
  return row.startedAt.getTime() <= agentStart + START_TOLERANCE_MS;
}

/** Способ третий: в панели работает не сам агент, а его клиент — `claude attach <id>`.
 *  Сама сессия при этом фоновая, поля `tmux` у её записи нет вовсе, и по адресу панели
 *  реестр про неё не знает ничего. Связывает их только идентификатор сессии в аргументах
 *  клиента, поэтому здесь — единственное место, где модуль смотрит на аргументы процесса.
 *
 *  Правило нарочно строгое, и обе его половины нужны: команда процесса должна называться
 *  `claude` (иначе началом идентификатора сессии оказался бы, например, хеш в `git log`),
 *  а сам аргумент — быть началом РОВНО ОДНОЙ сессии реестра (иначе панель отдала бы чужую
 *  беседу). Не сошлось — молчим и отвечаем прежним способом. */
async function claudeAttached(
  pane: string,
  snap: Snapshot,
  src: TranscriptSources,
): Promise<TranscriptResult | undefined> {
  const pid = (await panesOf(snap, src)).get(pane);
  if (pid === undefined) return undefined;
  const { all } = await registryOf(snap, src);
  if (all.length === 0) return undefined;
  const processes = await processesOf(snap, src);
  for (const kid of descendants(pid, processes)) {
    const args = processes.get(kid)?.args;
    if (!args) continue;
    const words = args.split(/\s+/);
    if (path.basename(words[0]) !== 'claude') continue;
    for (const word of words.slice(1)) {
      if (!ATTACH_ID_RE.test(word)) continue;
      const entry = soleSession(all, word.toLowerCase());
      if (!entry) continue;
      // Клиент жив всегда — он и есть процесс панели; «живость» здесь про саму сессию:
      // фоновый агент мог завершиться, а клиент остаться на экране с её последним видом.
      const own = processes.get(entry.pid);
      const live = own !== undefined && entry.procStart !== undefined && sameStart(entry.procStart, own.startedAt);
      return claudeFile(entry, live, src);
    }
  }
  return undefined;
}

/** Запись сессии, чей идентификатор начинается с этого аргумента, — и только если такая
 *  сессия одна. Одну сессию реестр может описывать несколькими записями (перезапуск под
 *  новым pid), поэтому считаем различные идентификаторы, а из записей берём позднейшую. */
function soleSession(all: ClaudeEntry[], prefix: string): ClaudeEntry | undefined {
  let best: ClaudeEntry | undefined;
  for (const entry of all) {
    if (!entry.sessionId.toLowerCase().startsWith(prefix)) continue;
    if (best && best.sessionId !== entry.sessionId) return undefined;
    if (!best || entry.startedAt > best.startedAt) best = entry;
  }
  return best;
}

/** Файл беседы Claude: каталог — из рабочего каталога сессии, имя — из её идентификатора.
 *  Обе составляющие пришли из чужого файла, поэтому обе обезврежены до сборки пути:
 *  каталог кодируется посимвольно, идентификатор проверен SESSION_ID_RE. Полнота у Claude
 *  всегда подтверждена (D01), различается только «живость» записи. */
async function claudeFile(entry: ClaudeEntry, live: boolean, src: TranscriptSources): Promise<TranscriptResult> {
  const projects = path.join(src.home, CLAUDE_PROJECTS_DIR);
  const file = path.join(projects, encodeCwd(entry.cwd), `${entry.sessionId}.jsonl`);
  // Сам собранный путь проверяется тем же правилом, что и путь из открытых файлов Codex:
  // сегодня обе составляющие уже обезврежены по отдельности, поэтому ложным условие стать
  // не может, но защищать два пути по-разному значит держать одну из дверей приоткрытой.
  if (!withinDir(file, projects))
    return fail('unknown-format', `Транскрипт сессии ${entry.sessionId} не лежит там, где его держит Claude: ${file}`);
  // Файла нет — это не «формат незнаком»: путь собран по знакомому правилу, а беседы
  // просто ещё нет. Так выглядит запущенная и ни разу не спрошенная сессия (проверено на
  // живых данных: запись есть, транскрипта нет нигде). Второе объяснение — сессия пишет
  // под другим рабочим каталогом, чем записано в реестре; снаружи они неразличимы.
  if (!(await src.isFile(file)))
    return fail(
      'no-transcript',
      `Беседы сессии ${entry.sessionId} на диске ещё нет: ${file} (её не начинали или рабочий каталог сменился)`,
    );
  return found('claude', file, true, live, entry.sessionId);
}

export interface CodexMeta {
  root: boolean;
  started: number;
  /** Поток самого файла (`payload.id`): им же файл назван на диске. */
  thread: string;
  /** Поток, от которого этот отпочкован; пусто — начало беседы здесь же. */
  forkedFrom: string;
}

/** Первая строка rollout'а Codex: `session_meta`. Вложенный поток узнаётся по родителю и
 *  по `source.subagent`; у корневого `source` — строка «cli», родителя нет. */
export function codexMeta(head: string): CodexMeta | undefined {
  const line = head.split('\n')[0] ?? '';
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.type !== 'session_meta') return undefined;
  const payload =
    typeof rec.payload === 'object' && rec.payload !== null ? (rec.payload as Record<string, unknown>) : {};
  const source = payload.source;
  const nested =
    (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.length > 0) ||
    (typeof source === 'object' && source !== null && 'subagent' in (source as Record<string, unknown>));
  const stamp = Date.parse(String(payload.timestamp ?? rec.timestamp ?? ''));
  const forkedFrom = typeof payload.forked_from_id === 'string' ? payload.forked_from_id : '';
  const thread = typeof payload.id === 'string' ? payload.id : '';
  return { root: !nested, started: Number.isFinite(stamp) ? stamp : 0, thread, forkedFrom };
}

/** Процесс панели и все его потомки: у Codex rollout держит открытым не тот процесс, что
 *  запущен в панели, а его потомок (замер: node-обёртка не держит ничего). */
function descendants(root: number, processes: Map<number, ProcessRow>, skip?: (row: ProcessRow) => boolean): number[] {
  const byParent = new Map<number, number[]>();
  for (const row of processes.values()) {
    if (skip?.(row)) {
      if (row.pid === root) return [];
      continue;
    }
    const kids = byParent.get(row.ppid) ?? [];
    kids.push(row.pid);
    byParent.set(row.ppid, kids);
  }
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const kid of byParent.get(pid) ?? [])
      if (!seen.has(kid)) {
        seen.add(kid);
        queue.push(kid);
      }
  }
  return [...seen];
}

/** Сверка процесса перед клавишами /resume. PID панели может принадлежать оболочке
 * и сохраниться после выхода одного агента и запуска другого. */
export async function resumeProcess(root: number, agent: 'claude' | 'codex'): Promise<string | undefined> {
  const processes = new Map((await defaultProcessTable()).map((row) => [row.pid, row]));
  const identity = (row: ProcessRow): [number, number] => [row.pid, row.startedAt.getTime()];
  const pane = processes.get(root);
  if (!pane) return;
  const matches = descendants(root, processes).map((pid) => processes.get(pid)!).filter(({ args = '' }) => {
    if (agent === 'codex') return isCodexTui(args);
    const program = path.basename(args.split(/\s/, 1)[0]!);
    return program === 'claude' || /^\d+\.\d+\.\d+$/.test(program);
  });
  if (matches.length === 0 && !/^(?:\S+\/)?node\b/.test(pane.args ?? '')) return;
  return JSON.stringify([identity(pane), ...matches.map(identity)]);
}

/** После /resume или первого сообщения у клиента может появиться новый транскрипт. */
export function forgetCodexTranscript(pane: string): void {
  codexCache.delete(pane);
}

function isCodexDaemon(row: ProcessRow): boolean {
  return /^(?:\S*\/)?codex\s+.*\bapp-server\b/.test(row.args ?? '');
}

/** У панели ровно один живой клиент, неоднозначен только выбор журнала. */
function pendingCodex(detail: string): TranscriptFailure {
  return { ...fail('transcript-pending', detail), agent: 'codex' };
}

/** Новые TUI передают запись беседы общему daemon. Каталог — только фильтр:
 *  при неоднозначности не выбираем «самый свежий» журнал чужой панели. */
async function daemonCodexThread(client: number, processes: Map<number, ProcessRow>, src: TranscriptSources): Promise<TranscriptResult | undefined> {
  const daemons = [...processes.values()].filter(isCodexDaemon);
  if (!daemons.length) return undefined;
  const cwd = await src.processCwd(client);
  if (!cwd) return undefined;
  // Другой TUI в том же каталоге может ещё не открыть свой rollout. Даже один
  // подходящий файл daemon тогда не доказывает, что он принадлежит этой панели.
  for (const row of processes.values()) {
    if (row.pid === client || !isCodexTui(row.args ?? '')) continue;
    if ((await cwdOrNone(row.pid, src)) === cwd)
      return pendingCodex('Несколько клиентов Codex в одном каталоге: невозможно однозначно выбрать журнал');
  }
  const root = path.join(src.home, CODEX_SESSIONS_DIR);
  const files = new Set(await src.openFiles(daemons.map((row) => row.pid)));
  const matches: { file: string; meta: CodexMeta }[] = [];
  for (const file of files) {
    if (!withinDir(file, root) || !file.endsWith('.jsonl')) continue;
    let head: string;
    try { head = await src.readHead(file, HEAD_BYTES); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; throw err; }
    const meta = codexMeta(head);
    if (!meta?.root) continue;
    const payload = JSON.parse(head.split('\n')[0]).payload;
    if (payload.cwd !== cwd || !['codex-tui', 'codex-cli'].includes(payload.originator)) continue;
    matches.push({ file, meta });
  }
  if (matches.length > 1) return pendingCodex('Несколько бесед Codex в каталоге панели: невозможно однозначно выбрать журнал');
  const match = matches[0];
  return match ? found('codex', match.file, !match.meta.forkedFrom, true, match.meta.thread) : undefined;
}

/** TUI-клиент Codex в строке процесса (не демон `app-server`). */
function isCodexTui(args: string): boolean {
  return /^(?:\S*\/)?codex(?:$|\s+(?:-|resume\b|fork\b))/.test(args) && !/\bapp-server\b/.test(args);
}

/** Заголовок панели по её адресу; панели нет или tmux не ответил — undefined. */
async function defaultPaneTitle(pane: string, socketName?: string): Promise<string | undefined> {
  const id = /\.(%\d+)$/.exec(pane)?.[1];
  if (!id) return undefined;
  try {
    const out = await runTmux(['display-message', '-p', '-t', id, '#{pane_title}'], { socketName, timeoutMs: EXEC_TIMEOUT_MS });
    return out.replace(/\n$/, '');
  } catch {
    return undefined;
  }
}

/** Привязка клиента Codex к потоку по названию: заголовок панели (без индикатора состояния)
 *  равен названию ровно одного корневого потока её рабочего каталога в базе состояния Codex.
 *  Любая неоднозначность или сбой — undefined, и определитель идёт прежним путём: этот
 *  способ уточняет ответ, а не заменяет остальные. */
async function codexByTitle(
  pane: string,
  client: number,
  src: TranscriptSources,
): Promise<TranscriptResult | undefined> {
  try {
    const title = sessionTitleText((await src.paneTitle(pane)) ?? '');
    if (!title) return undefined;
    const cwd = await src.processCwd(client);
    if (!cwd) return undefined;
    const threads = await src.codexThreads(cwd);
    const matches = (threads ?? []).filter((t) => t.name === title);
    if (matches.length !== 1) return undefined;
    const file = matches[0].rolloutPath;
    // Файл обязан быть настоящим корневым rollout: база чужая, и на слово ей не верим.
    if (!withinDir(file, path.join(src.home, CODEX_SESSIONS_DIR)) || !file.endsWith('.jsonl')) return undefined;
    const meta = codexMeta(await src.readHead(file, HEAD_BYTES));
    if (!meta?.root) return undefined;
    return found('codex', file, !meta.forkedFrom, true, meta.thread);
  } catch {
    return undefined;
  }
}

async function codexThread(
  local: number[],
  client: number | undefined,
  processes: Map<number, ProcessRow>,
  src: TranscriptSources,
): Promise<TranscriptResult | undefined> {
  const root = path.join(src.home, CODEX_SESSIONS_DIR);
  if (!local.length) return undefined;
  const open = await src.openFiles(local);
  const files = open.filter((f) => withinDir(f, root) && f.endsWith('.jsonl')).sort();
  if (files.length === 0) return client === undefined ? undefined : daemonCodexThread(client, processes, src);
  let best: { file: string; started: number; forkedFrom: string; thread: string } | undefined;
  let metaSeen = false;
  for (const file of files) {
    let head: string;
    try {
      head = await src.readHead(file, HEAD_BYTES);
    } catch (err) {
      // Файл мог уйти вместе с завершившимся потоком — это не сбой обхода.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const meta = codexMeta(head);
    if (!meta) continue;
    metaSeen = true;
    if (!meta.root) continue;
    if (!best || meta.started > best.started) best = { file, started: meta.started, forkedFrom: meta.forkedFrom, thread: meta.thread };
  }
  if (!best)
    return fail(
      'unknown-format',
      metaSeen
        ? `Codex держит открытыми только вложенные потоки: корневого среди ${files.length} файлов нет`
        : 'Первая строка транскрипта Codex — не session_meta: формат rollout не разобран',
    );
  // Корневой поток пишет живой процесс панели; отпочкованный от другого потока помечаем
  // неполным — начало беседы осталось в файле, из которого его отпочковали.
  return found('codex', best.file, !best.forkedFrom, true, best.thread);
}

/** Клиент opencode — TUI или разовый `opencode run`, но не сам фоновый сервер. */
function isOpencodeClient(args: string): boolean {
  const words = args.split(/\s+/);
  return path.basename(words[0] ?? '') === 'opencode' && words[1] !== 'serve';
}

/** Каталог чужого процесса: он мог завершиться между ps и lsof — тогда он никому не мешает. */
async function cwdOrNone(pid: number, src: TranscriptSources): Promise<string | undefined> {
  try {
    return await src.processCwd(pid);
  } catch {
    return undefined;
  }
}

/** Способ четвёртый: opencode. Его беседы — строки общей базы фонового сервера, а сам TUI
 *  ни файла беседы, ни базы открытыми не держит, поэтому привязка — по рабочему каталогу:
 *  беседа каталога панели, тронутая последней. Каталог не различает два клиента в нём, и
 *  тогда ответ — отказ, а не догадка: отдать панели беседу соседа хуже, чем не отдать
 *  ничего. Беседа, которую не трогали с запуска клиента, — прошлая: свежий TUI беседы ещё
 *  не начал, и показывать вместо неё вчерашнюю значит врать. */
async function opencodeThread(pane: string, snap: Snapshot, src: TranscriptSources): Promise<TranscriptResult | undefined> {
  const pid = (await panesOf(snap, src)).get(pane);
  if (pid === undefined) return undefined;
  const processes = await processesOf(snap, src);
  const mine = descendants(pid, processes);
  const clients = mine.filter((id) => isOpencodeClient(processes.get(id)?.args ?? ''));
  if (clients.length === 0) return undefined;
  if (clients.length > 1)
    return fail('lookup-failed', `В панели ${pane} несколько клиентов opencode: беседу панели не выбрать однозначно`);
  const client = clients[0];
  const cwd = await src.processCwd(client);
  if (!cwd) return fail('lookup-failed', `Рабочий каталог клиента opencode ${client} не определён`);
  const own = new Set(mine);
  for (const row of processes.values()) {
    if (own.has(row.pid) || !isOpencodeClient(row.args ?? '')) continue;
    if ((await cwdOrNone(row.pid, src)) === cwd)
      return fail('lookup-failed', `Несколько клиентов opencode в каталоге ${cwd}: беседу панели не выбрать однозначно`);
  }
  const db = opencodeDbPath(src.home);
  const sessions = await src.opencodeSessions(db, cwd);
  if (sessions === null) return fail('unknown-format', `База opencode ${db} незнакомой схемы: таблицы бесед не те`);
  let best: OpencodeSession | undefined;
  for (const s of sessions) if (!best || s.active > best.active) best = s;
  const started = processes.get(client)?.startedAt.getTime() ?? 0;
  if (!best || best.active + START_TOLERANCE_MS < started)
    return fail('no-transcript', `Клиент opencode в ${cwd} с запуска беседы ещё не вёл`);
  return { ok: true, agent: 'opencode', files: [db], session: best.id, complete: !best.forked, live: true };
}

/** Обход открытых файлов стоит от 0,05 до 1,5 с на панель, а панелей дюжина: держим результат
 *  на панель с ключом из pid и времени его старта — сменился процесс, запись недействительна.
 *  Сбой обхода сюда не попадает: он летит исключением и кэш не трогает. */
async function tryCodex(pane: string, snap: Snapshot, src: TranscriptSources): Promise<TranscriptResult | undefined> {
  const pid = (await panesOf(snap, src)).get(pane);
  if (pid === undefined) return undefined;
  const processes = await processesOf(snap, src);
  const row = processes.get(pid);
  const key = `${pid}:${row ? row.startedAt.getTime() : 0}`;
  const hit = codexCache.get(pane);
  if (hit && hit.key === key && hit.until > Date.now()) return hit.value;
  // Общий app-server бывает потомком первого запустившего его клиента. Его файлы
  // принадлежат разным панелям и должны проходить проверку daemonCodexThread.
  const local = descendants(pid, processes, isCodexDaemon);
  const clients = local.filter((id) => isCodexTui(processes.get(id)?.args ?? ''));
  if (clients.length > 1) return fail('lookup-failed', `В панели ${pane} несколько клиентов Codex`);
  const client = clients[0];
  // Название потока в заголовке панели — самая точная привязка: при общем демоне Codex ни
  // открытые файлы, ни рабочий каталог панели друг от друга не отличают.
  let value = client === undefined ? undefined : await codexByTitle(pane, client, src);
  value ??= await codexThread(local, client, processes, src);
  // Клиент Codex в панели есть, а файла беседы нет ни у него, ни у демона: беседу ещё не
  // начинали — rollout появляется с первым сообщением. Это не «агента нет»: чат обязан
  // дать написать первый запрос. Помнится недолго — файл вот-вот появится.
  if (value === undefined && client !== undefined) {
    value = {
      ...fail('no-transcript', `Codex в панели ${pane} беседу ещё не начинал: файла беседы на диске нет`),
      agent: 'codex',
    };
  }
  const ttl = value && !value.ok && value.agent === 'codex' ? CODEX_FRESH_TTL_MS : CODEX_CACHE_TTL_MS;
  codexCache.set(pane, { key, until: Date.now() + ttl, value });
  return value;
}

/** Какой агент работает в панели и где лежат файлы его беседы. Не бросает: любой сбой
 *  обхода возвращается причиной отказа. */
export async function resolve(pane: string, sources?: Partial<TranscriptSources>): Promise<TranscriptResult> {
  const src = withDefaults(sources);
  if (!validPane(pane))
    return fail('unknown-format', `Адрес панели «${pane}» не разобран: ожидается «сессия:@окно.%панель»`);
  // Ослепший способ не отменяет второго: пробуем оба и только потом отвечаем причиной.
  // «Посмотреть не удалось» важнее «агента нет» — подменять второе первым значит врать.
  // Снимок берётся один на весь обход и дальше не пересматривается.
  const snap = fresh(src);
  let blind: string | undefined;
  let claude: ClaudeCandidates | undefined;
  try {
    claude = await claudeCandidates(pane, snap, src);
  } catch (err) {
    blind = describe(err);
  }
  // Живой агент панели важнее всего остального.
  if (claude?.alive) return claudeFile(claude.alive, true, src);
  let codex: TranscriptResult | undefined;
  try {
    codex = await tryCodex(pane, snap, src);
  } catch (err) {
    blind ??= describe(err);
  }
  if (codex) return codex;
  let opencode: TranscriptResult | undefined;
  try {
    opencode = await opencodeThread(pane, snap, src);
  } catch (err) {
    blind ??= describe(err);
  }
  if (opencode) return opencode;
  // Клиент `claude attach` идёт после живых способов: он говорит про сессию, которая
  // работает не здесь, и своего агента панели перебивать не должен.
  try {
    const attached = await claudeAttached(pane, snap, src);
    if (attached) return attached;
  } catch (err) {
    blind ??= describe(err);
  }
  // Запись, пережившая своего агента, идёт последней: живой обход Codex она обгонять не
  // должна, иначе панель отдаст беседу давно закрытой сессии как свою.
  if (claude?.stale)
    try {
      if (await staleFits(pane, claude.stale, snap, src)) return claudeFile(claude.stale, false, src);
    } catch (err) {
      blind ??= describe(err);
    }
  if (claude?.malformed)
    return fail('unknown-format', `Запись реестра Claude про панель ${pane} не разобрана: полей нет или они не те`);
  if (blind) return fail('lookup-failed', `Определить агента панели ${pane} не удалось: ${blind}`);
  // «Агента нет» говорим только про существующую панель. Панели нет — смотреть было негде,
  // и молча приравнивать это к пустой панели значит врать тому, кто спросил.
  try {
    const panes = await panesOf(snap, src);
    if (!panes.has(pane))
      return fail(
        'lookup-failed',
        panes.size === 0
          ? `Панели ${pane} нет: сокет tmux не отдал ни одной панели`
          : `Панели ${pane} нет среди ${panes.size} панелей сокета tmux`,
      );
  } catch (err) {
    return fail('lookup-failed', `Определить агента панели ${pane} не удалось: ${describe(err)}`);
  }
  return fail('no-agent', `В панели ${pane} нет агента, пишущего транскрипт`);
}

/** Клиенты Codex, запущенные в панели (сам процесс панели или его потомки; демон
 *  `app-server` клиентом не считается). Таблица процессов и панели — из того же снимка,
 *  что у `resolve`: при одних источниках второй раз они не опрашиваются. Сбой — исключением. */
export async function codexClients(pane: string, sources?: Partial<TranscriptSources>): Promise<ProcessRow[]> {
  const src = withDefaults(sources);
  const snap = fresh(src);
  const pid = (await panesOf(snap, src)).get(pane);
  if (pid === undefined) return [];
  const processes = await processesOf(snap, src);
  const rows: ProcessRow[] = [];
  for (const id of descendants(pid, processes)) {
    const row = processes.get(id);
    if (row && isCodexTui(row.args ?? '')) rows.push(row);
  }
  return rows;
}

/** Исполняемый файл процесса тем же способом, каким определитель смотрит открытые файлы:
 *  `lsof` на macOS, `/proc` на Linux. */
export function processExecutable(pid: number, sources?: Partial<TranscriptSources>): Promise<string | undefined> {
  return withDefaults(sources).executable(pid);
}

/** Сбрасывает и кэш обхода Codex, и снимок общих источников. */
export function clearCache(): void {
  codexCache.clear();
  snapshot = { at: 0, pending: 0 };
}

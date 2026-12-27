// Живое состояние и действия чата: что сейчас на экране агента в сессии и нажатия клавиш
// за человека — отправить запрос, ответить на вопрос, прервать, сменить режим, открыть
// меню модели, сжать контекст, забрать текст из строки агента.
//
// Правило модуля — «не распознали — молчим». Перед любыми клавишами экран перечитывается;
// каждый следующий шаг многошагового действия ждёт, пока экран подтвердит предыдущий, и
// при первой нестыковке действие останавливается причиной `stale` — дальше клавиши не
// идут. Чат не клиент tmux: чтение и ввод — одноразовые вызовы `pane-io`, размер окна
// они не трогают.

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type {
  ActResult,
  AgentActivity,
  AgentId,
  ChatAction,
  ChatFailure,
  LiveResult,
  NativeCommand,
  ResumeAction,
  ScreenOption,
  ScreenState,
} from '@termhub/protocol/chat';
import { isResumeQuery } from '@termhub/protocol/chat';

import { profileOf, isTested, type AgentProfile, type NotesSign } from './agent-profiles.js';
import type { ResumeSnapshot } from './agent-resume.js';
import { NATIVE_SLASH, nativeCommand, readNativeReport, type NativeSnapshot } from './agent-native.js';
import { actNative } from './agent-native-actions.js';
import {
  readDialogSign,
  readModeName,
  readPending,
  readPicker,
  readPopup,
  readPopupPick,
  readScreen,
  type PendingInvite,
} from './agent-screen.js';
import {
  codexClients,
  forgetCodexTranscript,
  processExecutable,
  resumeProcess,
  resolve as resolvePane,
  HEAD_BYTES,
  type TranscriptResult,
  type TranscriptSources,
} from './agent-transcript.js';
import { capturePane, clearBell, pasteText, sendKeys, type PaneShot } from './pane-io.js';
import { isExistingSessionName, isSessionEndedError } from './tmux-session.js';
import { failureReason } from './tmux-run.js';
import { structuredActivity, type ActivityPlace } from './agent-runtime.js';

/** Версия и модель агента — то, чего экран не называет. */
export interface AgentInfo {
  version?: string;
  model?: string;
  /** Откуда версия: `process` — у программы, запущенной в панели; `transcript` — из файла
   *  беседы, то есть версия, которой беседа записана (у Codex — которой поток был создан).
   *  Вторая — запасная: запущенная программа может быть уже другой. */
  source?: 'process' | 'transcript';
}

/** Где искать запущенную программу агента: панель и источники определителя. */
export interface VersionPlace {
  /** Адрес панели в виде определителя: `сессия:@окно.%панель`. */
  pane: string;
  socketName?: string;
  home?: string;
  /** Подмена источников определителя — шов для тестов. */
  sources?: Partial<TranscriptSources>;
}

/** Источники — единственный шов: живой tmux, определитель и чтение транскрипта
 *  подменяются здесь и только здесь. */
export interface LiveSources {
  home: string;
  /** Сокет tmux рабочих сессий (в проде — config.TMUX_SOCKET). */
  socketName?: string;
  capture(session: string): Promise<PaneShot>;
  /** Ограниченная история только для ответа команды-справки, никогда для клавиш меню. */
  captureReport?(session: string): Promise<PaneShot>;
  /** `pane` — адрес из снимка: клавиши идут в панель, чей экран сверяли. */
  send(session: string, bytes: Uint8Array, pane?: string): Promise<void>;
  paste(session: string, text: string, pane?: string): Promise<void>;
  /** Погасить флаг звонка окна сессии (`clearBell`). */
  seen(session: string): Promise<void>;
  resolve(pane: string): Promise<TranscriptResult>;
  resumeProcess?(pid: number, agent: AgentId): Promise<string | undefined>;
  /** Версия и модель: `file` — текущий файл беседы (его может ещё не быть),
   *  `command` — команда панели, `where` — панель, в которой ищется запущенная программа. */
  version(agent: AgentId, file: string | undefined, command: string, where?: VersionPlace): Promise<AgentInfo>;
  /** Неавторитетное для клавиш наблюдение: текущий процесс и только его файл беседы. */
  activity?(place: ActivityPlace): Promise<AgentActivity | undefined>;
  sleep(ms: number): Promise<void>;
  /** Монотонные часы, мс: по ним живёт память ключей идемпотентности. */
  now(): number;
}

/** Шаг опроса экрана после клавиш. */
const STEP_MS = 120;
/** Сколько ждать, что экран подтвердит шаг. */
const SETTLE_MS = 2400;
/** Сколько опросов подряд экран обязан не меняться, чтобы считаться устоявшимся. */
const CALM_STEPS = 2;
/** Сколько ждать меню модели (история 49а). */
const MENU_MS = 5000;
/** Пауза между нажатиями стирания строки: в замере они шли раздельно. */
const KEY_GAP_MS = 300;
/** Хвост транскрипта, в котором ищутся версия и модель. */
const TAIL_BYTES = 256 * 1024;

/** Путь ответа с несколькими отметками: клавиша перехода к подтверждению и подпись
 *  варианта, который отправляет ответы. Измерено только у Claude (docs/native-agent-ui). */
const MULTI_FLOW: Partial<Record<AgentId, { next: string; submit: RegExp }>> = {
  claude: { next: '\x1b[C', submit: /^Submit answers$/ },
};

/** Сколько помнится ключ идемпотентности доставленного запроса и сколько их помнится всего. */
const KEY_TTL_MS = 2 * 60 * 1000;
const KEY_MAX = 512;
const KEY_LIMIT = 128;

const UNKNOWN: ScreenState = { kind: 'unknown' };
const encoder = new TextEncoder();

/** Состояние экрана агента в сессии. Не бросает: любой сбой — причиной отказа. */
export async function sessionLive(session: string, sources?: Partial<LiveSources>): Promise<LiveResult> {
  const src = withDefaults(sources);
  try {
    const ctx = await look(session, src);
    if (!ctx.ok) return ctx;
    const { profile, screen } = ctx;
    const [info, activity] = await Promise.all([
      src.version(ctx.agent, ctx.file, ctx.command, { pane: ctx.pane, socketName: src.socketName, home: src.home })
        .catch((): AgentInfo => ({})),
      src.activity({ agent: ctx.agent, session, pane: ctx.pane, file: ctx.file, socketName: src.socketName, home: src.home })
        .catch(() => undefined),
    ]);
    noteSource(session, ctx.agent, info);
    const model = screen.model ?? info.model ?? (ctx.agent === 'claude' ? claudeWelcomeModel(ctx.lines) : undefined);
    return {
      ok: true,
      agent: ctx.agent,
      ...(info.version === undefined ? {} : { version: info.version }),
      tested: isTested(ctx.agent, info.version),
      ...(model === undefined ? {} : { model }),
      screen,
      ...(activity ? { activity } : {}),
      modes: profile.modes.map(({ id, label }) => ({ id, label })),
      models: profile.models.map(({ id, label }) => ({ id, label })),
      nativeCommands: Object.keys(NATIVE_SLASH[ctx.agent]) as NativeCommand[],
    };
  } catch (err) {
    if (isSessionEndedError(err)) return fail('session-ended', `session ${session} has ended`);
    return fail('lookup-failed', `cannot read the screen of ${session}: ${describe(err)}`);
  }
}

/** Действие чата: клавиши в панель агента после сверки экрана. Не бросает. Действия
 *  одной сессии идут строго по очереди — два сразу перемешали бы клавиши.
 *
 *  Запрос с ключом идемпотентности (`prompt.key`) доставляется один раз: повтор с тем же
 *  ключом и текстом в той же сессии в течение двух минут клавиш не шлёт и получает прежний
 *  ответ (идущий — тот же, которого ждёт первый). Помнится всякий исход, при котором клавиша
 *  отправки или очереди уже ушла в панель, — и успех, и отказ после неё (сменилась активная
 *  панель, агент не у строки ввода, сорвался опрос экрана): агент запрос мог получить, и
 *  повтор отправил бы его второй раз. Отказ до клавиши (сверка экрана не сошлась, `busy`,
 *  вставка не подтвердилась) не помнится: запрос не отправлен, повтор идёт заново. */
export function sessionAct(session: string, action: ChatAction, sources?: Partial<LiveSources>): Promise<ActResult> {
  const src = withDefaults(sources);
  /** Клавиша отправки или очереди запроса ушла в панель (ставится до самой посылки). */
  const sent = { submitted: false };
  const job = (): Promise<ActResult> =>
    sessionQueue(session, src.socketName, async () => {
      try {
        const ctx = await look(session, src);
        if (!ctx.ok) return ctx;
        ctx.sent = sent;
        const result = await run(ctx, action);
        // Экран другой панели действие не подтверждает: успех по нему был бы догадкой.
        if (result.ok && ctx.moved) {
          return fail(
            'stale',
            'the active pane of the session or the program in it changed during the action: its outcome is not confirmed',
          );
        }
        return result;
      } catch (err) {
        if (isSessionEndedError(err)) return fail('session-ended', `session ${session} has ended`);
        return fail('lookup-failed', `cannot act in ${session}: ${describe(err)}`);
      }
    });
  const key = action.kind === 'prompt' || action.kind === 'command' ? action.key : undefined;
  if (typeof key !== 'string' || key === '' || key.length > KEY_LIMIT) return job();

  const id = `${src.socketName ?? ''}\u0000${session}\u0000${key}`;
  const now = src.now();
  for (const [known, entry] of delivered) {
    if (now - entry.at >= KEY_TTL_MS) delivered.delete(known);
  }
  const text = action.kind === 'prompt' ? action.text : action.kind === 'command' ? `native:${action.command}` : '';
  const known = delivered.get(id);
  if (known && known.text === text) return known.result;
  const result = job();
  const entry: Delivered = { at: now, text, result };
  delivered.delete(id);
  delivered.set(id, entry);
  while (delivered.size > KEY_MAX) delivered.delete(delivered.keys().next().value!);
  void result.then((outcome) => {
    if (!outcome.ok && !sent.submitted && delivered.get(id) === entry) delivered.delete(id);
  });
  return result;
}

interface Delivered {
  at: number;
  text: string;
  result: Promise<ActResult>;
}

/** Доставленные запросы по ключу идемпотентности (сокет tmux, сессия, ключ). */
const delivered = new Map<string, Delivered>();

/** Очередь клавиш сессии (ключ — сокет tmux и имя сессии): всё, что нажимает клавиши в
 *  панели агента, идёт через неё — действия чата и сверка списка команд. */
export function sessionQueue<T>(session: string, socketName: string | undefined, job: () => Promise<T>): Promise<T> {
  return serial(`${socketName ?? ''}\u0000${session}`, job);
}

interface Ctx {
  ok: true;
  session: string;
  src: LiveSources;
  agent: AgentId;
  profile: AgentProfile;
  pane: string;
  process?: number;
  agentProcess?: string;
  command: string;
  file: string | undefined;
  screen: ScreenState;
  resume?: ResumeSnapshot;
  native?: NativeSnapshot;
  nativePinned?: boolean;
  /** Приглашение «вопрос ждёт» на этом экране: какая клавиша им названа. */
  invite: PendingInvite | undefined;
  /** Строки экрана, по которым он распознан. */
  lines: string[];
  /** Посреди действия активной оказалась другая панель или в панели сменилась команда:
   *  исход действия не подтверждён. */
  moved: boolean;
  /** Отметка «клавиша отправки запроса ушла» — её читает память ключей идемпотентности. */
  sent?: { submitted: boolean };
}

/** Сессия → снимок экрана → агент панели → распознанный экран. */
async function look(session: string, src: LiveSources): Promise<Ctx | ChatFailure> {
  if (!isExistingSessionName(session)) return fail('lookup-failed', `session name is not a session name: «${session}»`);
  let shot: PaneShot;
  try {
    shot = await src.capture(session);
  } catch (err) {
    if (isSessionEndedError(err)) return fail('session-ended', `session ${session} has ended`);
    return fail('lookup-failed', `cannot read the screen of ${session}: ${describe(err)}`);
  }
  const found = await src.resolve(shot.pane);
  let agent: AgentId;
  let file: string | undefined;
  if (found.ok) {
    // Запись определителя пережила агента: файл беседы верен, а в панели уже не он. Кадр
    // агента при этом остаётся на экране, и по нему клавиши ушли бы в оболочку.
    if (!found.live) return fail('no-agent', `the agent that wrote the transcript no longer runs in ${shot.pane}`);
    agent = found.agent;
    file = found.files.at(-1);
  } else if (found.agent === 'codex' && (found.reason === 'no-transcript' || found.reason === 'transcript-pending')) {
    // Определитель подтвердил клиента этой панели. До появления собственного журнала
    // проверяем команду и экран как обычно, без истории и событий соседней беседы.
    agent = found.agent;
  } else if (found.reason === 'no-transcript' && found.agent === 'opencode') {
    // То же для opencode: клиент в панели есть, беседы в базе ещё нет.
    agent = found.agent;
  } else if (found.reason === 'no-transcript' && claudeCommand(shot.command)) {
    // То же, когда определитель агента не назвал: Claude зовёт процесс панели версией.
    agent = 'claude';
  } else if (
    found.reason === 'no-agent' &&
    claudeCommand(shot.command) &&
    readScreen(shot.lines, profileOf('claude')).kind !== 'unknown'
  ) {
    // Claude до принятия экрана доверия каталогу в реестре сессий ещё не записан: агента
    // называют команда панели и экран, который читается его профилем.
    agent = 'claude';
  } else if (
    found.reason === 'no-agent' &&
    opencodeCommand(shot.command) &&
    readScreen(shot.lines, profileOf('opencode')).kind !== 'unknown'
  ) {
    // То же для opencode: клиент в панели есть, определитель не нашёл базу бесед.
    agent = 'opencode';
  } else {
    return { ok: false, reason: found.reason, detail: found.detail };
  }
  const profile = profileOf(agent);
  if (!profile.command.test(shot.command)) {
    return fail('no-agent', `the pane ${shot.pane} runs «${shot.command}», not ${profile.name}`);
  }
  const scope = { session, src, agent, pane: shot.pane, process: shot.process, command: shot.command, file, profile };
  const observed = await screenWithProcess(shot.lines, scope);
  return {
    ok: true,
    ...scope,
    ...observed,
    invite: readPending(shot.lines, profile),
    lines: shot.lines,
    moved: false,
  };
}

function claudeWelcomeModel(lines: string[]): string | undefined {
  // В новой беседе транскрипт ещё пуст. Модель указана на второй строке логотипа.
  const rows = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim());
  const logo = rows.findIndex((row) => /^▐▛███▛[█▌]\s+Claude Code v\d/.test(row));
  if (logo < 0) return undefined;
  return /^▝▜████(?:██▀|█▛▘)\s+(.+?)(?: with [\w-]+ effort)?\s+·/.exec(rows[logo + 1] ?? '')?.[1];
}

function claudeCommand(command: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(command) || /^claude\b/.test(command);
}

function opencodeCommand(command: string): boolean {
  return /^opencode\b/.test(command);
}

/** Отпечаток сохраняет пробелы, порядок и границы сообщений: равное число сообщений
 *  не доказывает, что человек подтвердил нынешнюю очередь. Штампуется каждый снимок,
 *  в том числе возвращаемый после Act, а не только ответ Live. */
type ScreenScope = Pick<Ctx, 'session' | 'src' | 'agent' | 'pane' | 'process' | 'agentProcess' | 'command' | 'file' | 'profile'>;
type ScreenRead = Pick<Ctx, 'screen' | 'resume' | 'native'>;

function stampedScreen(lines: string[], ctx: ScreenScope): ScreenRead {
  let resume: ResumeSnapshot | undefined;
  let native: NativeSnapshot | undefined;
  const screen = readScreen(lines, ctx.profile, (snapshot) => {
    resume = snapshot;
    return resumeStamp(ctx, snapshot);
  }, (snapshot) => {
    native = snapshot;
    return nativeStamp(ctx, snapshot);
  });
  // Отпечаток префикса не доказывает скрытый хвост. Неполная очередь остаётся
  // видимой, но управлять ею можно только в терминале самого агента.
  if (!screen.queue?.length || screen.queue.some((item) => item.cut) ||
    (screen.queued !== undefined && screen.queued !== screen.queue.length)) return { screen, resume, native };
  const value = [
    'termhub-queue-v1', ctx.src.socketName ?? '', ctx.session, ctx.pane, ctx.agent,
    ctx.command, ctx.file ?? '', screen.kind, screen.input ?? null, screen.pending ?? false,
    screen.queued ?? null, screen.queue.map((item) => [item.text, item.cut === true]),
    screen.queueEdit ?? null, screen.queueSend === true,
  ];
  return { screen: { ...screen, queueStamp: createHash('sha256').update(JSON.stringify(value)).digest('hex') } };
}

function resumeStamp(ctx: ScreenScope, snapshot: ResumeSnapshot): string {
  const value = [
    'termhub-resume-v1', ctx.src.socketName ?? '', ctx.session, ctx.pane, ctx.agent,
    ctx.command, ctx.process, ctx.agentProcess, ctx.file, snapshot,
  ];
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function nativeStamp(ctx: ScreenScope, snapshot: NativeSnapshot): string {
  const stable = snapshot.stampBody === undefined ? snapshot : { ...snapshot, menu: { ...snapshot.menu, body: snapshot.stampBody } };
  return createHash('sha256').update(JSON.stringify([
    'termhub-native-v1', ctx.src.socketName ?? '', ctx.session, ctx.pane, ctx.agent,
    ctx.command, ctx.process, ctx.agentProcess, ctx.file, stable,
  ])).digest('hex');
}

async function screenWithProcess(lines: string[], ctx: ScreenScope): Promise<ScreenRead & { agentProcess?: string }> {
  const observed = stampedScreen(lines, ctx);
  if ((!observed.resume && !observed.native) || !ctx.src.resumeProcess) return observed;
  const agentProcess = ctx.process === undefined ? undefined
    : await ctx.src.resumeProcess(ctx.process, ctx.agent).catch(() => undefined);
  if (!agentProcess) return { screen: { kind: 'menu', menu: observed.screen.menu } };
  if (observed.native) return {
    native: observed.native,
    screen: { ...observed.screen, native: { ...observed.native.menu, stamp: nativeStamp({ ...ctx, agentProcess }, observed.native) } },
    agentProcess,
  };
  return {
    resume: observed.resume,
    screen: { ...observed.screen, resume: { ...observed.resume!.menu, stamp: resumeStamp({ ...ctx, agentProcess }, observed.resume!) } },
    agentProcess,
  };
}

/** Экран той же панели заново. Активной стала другая панель или в панели сменилась
 *  команда (агент вышел, осталась оболочка) — экран «не узнан»: сверять чужой экран и
 *  слать по нему клавиши нельзя. */
async function peek(ctx: Ctx): Promise<ScreenState> {
  if (ctx.nativePinned) return (await peekResume(ctx)).screen;
  const shot = await ctx.src.capture(ctx.session);
  if (shot.pane !== ctx.pane || shot.command !== ctx.command) {
    ctx.moved = true;
    return UNKNOWN;
  }
  return (await screenWithProcess(shot.lines, ctx)).screen;
}

interface Seen extends ScreenRead {
  invite: PendingInvite | undefined;
  lines: string[];
}

/** То же, что `peek`, но со строками экрана и приглашением «вопрос ждёт». */
async function peekSeen(ctx: Ctx): Promise<Seen> {
  if (ctx.nativePinned) {
    const view = await peekResume(ctx);
    const lines = ctx.moved ? [] : ctx.lines;
    return { ...view, invite: readPending(lines, ctx.profile), lines };
  }
  const shot = await ctx.src.capture(ctx.session);
  if (shot.pane !== ctx.pane || shot.command !== ctx.command) {
    ctx.moved = true;
    return { screen: UNKNOWN, invite: undefined, lines: [] };
  }
  return {
    ...await screenWithProcess(shot.lines, ctx),
    invite: readPending(shot.lines, ctx.profile),
    lines: shot.lines,
  };
}

/** Ждёт, пока экран подтвердит шаг. `met: false` — срок вышел, экран — последний. */
async function until(
  ctx: Ctx,
  ok: (screen: ScreenState) => boolean,
  ms: number = SETTLE_MS,
): Promise<{ screen: ScreenState; met: boolean }> {
  let screen: ScreenState = UNKNOWN;
  for (let i = Math.ceil(ms / STEP_MS); i > 0; i--) {
    await ctx.src.sleep(STEP_MS);
    screen = await peek(ctx);
    if (ok(screen)) return { screen, met: true };
  }
  return { screen, met: false };
}

function press(ctx: Ctx, keys: string): Promise<void> {
  return ctx.src.send(ctx.session, encoder.encode(keys), ctx.pane);
}

/** Строка ввода агента на экране: ждёт или работает. */
function atInput(screen: ScreenState): boolean {
  return screen.kind === 'idle' || screen.kind === 'working';
}

function differs(a: ScreenState, b: ScreenState): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

async function run(ctx: Ctx, action: ChatAction): Promise<ActResult> {
  const { screen, profile } = ctx;
  if (action.kind === 'resume') return resume(ctx, action);
  if (action.kind === 'native') {
    const result = await actNative(ctx, action, {
      read: () => peekResume(ctx), send: (key) => press(ctx, key),
      paste: (text) => ctx.src.paste(ctx.session, text, ctx.pane), sleep: ctx.src.sleep,
    });
    if (result.ok && result.historyChanged && ctx.agent === 'codex') forgetCodexTranscript(ctx.pane);
    return result;
  }
  if (action.kind === 'interrupt') {
    // На ожидании ввода прерывать нечего, а Esc там не безобиден (два подряд у Claude —
    // меню отката).
    if (screen.kind === 'idle') return done(screen);
    // Что клавиша прерывания сделает на экране, который не узнан, неизвестно.
    if (screen.kind === 'unknown' || screen.menu === 'resume') {
      return fail('stale', 'agent screen is not recognized: the interrupt key is not sent blindly');
    }
    if (readDialogSign(ctx.lines, profile)?.noInterrupt === true) {
      return fail(
        'unsupported',
        "the interrupt key would interrupt the agent's turn, not this question: answer the question or skip it in the terminal",
      );
    }
    await press(ctx, profile.keys.interrupt);
    return done((await until(ctx, (s) => differs(s, screen))).screen);
  }
  if (screen.kind === 'unknown' || screen.kind === 'menu') {
    return fail('stale', `agent screen is ${screen.kind === 'menu' ? 'a menu' : 'not recognized'}`);
  }
  switch (action.kind) {
    case 'command':
      return openNative(ctx, action.command);
    case 'prompt':
      if (screen.kind === 'idle' && !screen.input) {
        const native = nativeCommand(ctx.agent, action.text);
        if (native) {
          if (!await pinNativeProcess(ctx)) return fail('stale', 'the CLI process could not be identified');
          return finishNative(ctx, native, await prompt(ctx, action));
        }
      }
      return prompt(ctx, action);
    case 'answer':
      return answer(ctx, action);
    case 'mark':
      return mark(ctx, action);
    case 'show-question':
      return showQuestion(ctx);
    case 'step':
      return step(ctx, action);
    case 'mode':
      return mode(ctx, action.to);
    case 'model':
      return openNative(ctx, 'model');
    case 'compact':
      return command(ctx, profile.commands.compact);
    case 'take-input':
      return takeInput(ctx);
    case 'unqueue':
      return unqueue(ctx, action);
    case 'send-now':
      return sendNow(ctx, action);
    case 'seen':
      await ctx.src.seen(ctx.session);
      return done(ctx.screen);
    default:
      return fail('unsupported', 'unknown action');
  }
}

type ResumeView = { screen: ScreenState; snapshot: ResumeSnapshot; stamp: string };

function resumeView({ screen, resume }: ScreenRead): ResumeView | undefined {
  return resume && screen.resume ? { screen, snapshot: resume, stamp: screen.resume.stamp } : undefined;
}

async function peekResume(ctx: Ctx): Promise<ScreenRead> {
  if (ctx.moved) return { screen: UNKNOWN };
  // Сверяем процесс до снимка, по которому будет отправлена клавиша.
  if (ctx.src.resumeProcess && ctx.process !== undefined &&
      await ctx.src.resumeProcess(ctx.process, ctx.agent).catch(() => undefined) !== ctx.agentProcess) {
    ctx.moved = true;
    return { screen: UNKNOWN };
  }
  const shot = await ctx.src.capture(ctx.session);
  if (shot.pane !== ctx.pane || shot.command !== ctx.command || shot.process !== ctx.process) {
    ctx.moved = true;
    return { screen: UNKNOWN };
  }
  ctx.lines = shot.lines;
  return stampedScreen(shot.lines, ctx);
}

async function afterResumeKey(
  ctx: Ctx, previous: ResumeView, accepts: (next: ResumeView) => boolean,
): Promise<ResumeView | undefined> {
  for (let i = 0; i < Math.ceil(SETTLE_MS / STEP_MS); i++) {
    await ctx.src.sleep(STEP_MS);
    const next = resumeView(await peekResume(ctx));
    if (next?.stamp === previous.stamp) continue;
    return next && accepts(next) ? next : undefined;
  }
  return undefined;
}

function resumeRow(snapshot: ResumeSnapshot, index: number, withGroup = true): string {
  const { key, label, meta } = snapshot.menu.entries[index]!;
  return JSON.stringify([key, label, meta, withGroup ? snapshot.groups[index] : undefined]);
}

function resumeMoved(from: ResumeView, to: ResumeView, target: string, allowScroll: boolean): boolean {
  const a = from.snapshot;
  const b = to.snapshot;
  if (a.settings !== b.settings || a.menu.query !== b.menu.query || a.menu.canClear !== b.menu.canClear ||
      a.total !== b.total || b.menu.entries.find((entry) => entry.selected)?.key !== target) return false;
  if (!allowScroll && (a.first !== b.first || a.menu.entries.length !== b.menu.entries.length)) return false;
  const firstShared = Math.max(a.first, b.first);
  const endShared = Math.min(a.first + a.menu.entries.length, b.first + b.menu.entries.length);
  if (firstShared >= endShared) return false;
  for (let row = firstShared; row < endShared; row++) {
    if (resumeRow(a, row - a.first) !== resumeRow(b, row - b.first)) return false;
  }
  return true;
}

function sameClaudeSearchResults(before: ResumeSnapshot, after: ResumeSnapshot): boolean {
  // При редактировании поиска скрыты заголовки групп. Выход возвращает их и
  // подвал навигации, сохраняя запрос, указатель и видимые строки.
  return !after.menu.canClear && before.menu.query === after.menu.query && before.first === after.first &&
    before.total === after.total && before.menu.entries.length === after.menu.entries.length &&
    before.menu.entries.every((entry, index) => entry.selected === after.menu.entries[index]!.selected &&
      resumeRow(before, index, false) === resumeRow(after, index, false));
}

async function confirmResume(ctx: Ctx, expected: ResumeView): Promise<ResumeView | undefined> {
  const fresh = resumeView(await peekResume(ctx));
  return fresh?.stamp === expected.stamp ? fresh : undefined;
}

function sameResumeSettings(ctx: Ctx, before: ResumeView, after: ResumeView): boolean {
  const a = before.snapshot;
  const b = after.snapshot;
  // Claude скрывает область поиска на время редактирования запроса.
  return a.settings === b.settings || (ctx.agent === 'claude' && a.menu.canClear !== b.menu.canClear);
}

async function pasteResumeQuery(ctx: Ctx, before: ResumeView, query: string): Promise<ResumeView | undefined> {
  await ctx.src.paste(ctx.session, query, ctx.pane);
  return afterResumeKey(ctx, before, (next) =>
    next.snapshot.menu.query === query && next.snapshot.menu.canClear && sameResumeSettings(ctx, before, next));
}

async function escapeResumeSearch(ctx: Ctx, before: ResumeView): Promise<ResumeView | undefined> {
  await press(ctx, '\x1b');
  return afterResumeKey(ctx, before, (next) =>
    next.snapshot.menu.query === '' && sameResumeSettings(ctx, before, next) &&
    (before.snapshot.menu.query !== '' || !next.snapshot.menu.canClear));
}

const staleResume = (): ChatFailure => fail('stale', 'the conversation picker changed');

async function searchResume(ctx: Ctx, current: ResumeView, query: string): Promise<ActResult> {
  const previous = current.snapshot.menu;
  if (previous.query === query && (query || !previous.canClear)) return done(current.screen);
  let editable: ResumeView | undefined = current;
  if (!query && !previous.canClear) {
    if (ctx.agent !== 'claude') return staleResume();
    // В списке Claude Escape закрывает меню. Вставка возвращает поле в режим поиска.
    const editing = await pasteResumeQuery(ctx, current, previous.query);
    editable = editing && await confirmResume(ctx, editing);
    if (!editable) return staleResume();
  }
  if (editable.snapshot.menu.canClear && (!query || editable.snapshot.menu.query)) {
    const cleared = await escapeResumeSearch(ctx, editable);
    if (!cleared) return staleResume();
    if (!query) return done(cleared.screen);
    editable = await confirmResume(ctx, cleared);
    if (!editable) return staleResume();
  }
  const after = await pasteResumeQuery(ctx, editable, query);
  return after ? done(after.screen) : staleResume();
}

async function cancelResume(ctx: Ctx, current: ResumeView): Promise<ActResult> {
  // Первый Escape может очистить запрос Claude, следующий — выйти из режима поиска.
  for (let index = 0; index < 2 && current.snapshot.menu.canClear; index++) {
    const cleared = await escapeResumeSearch(ctx, current);
    if (!cleared) return staleResume();
    const fresh = await confirmResume(ctx, cleared);
    if (!fresh) return staleResume();
    current = fresh;
  }
  if (current.snapshot.menu.canClear) return staleResume();
  await press(ctx, '\x1b');
  const after = await resumeClosed(ctx);
  return after ? done(after) : staleResume();
}

async function resume(ctx: Ctx, action: ResumeAction): Promise<ActResult> {
  const initial = resumeView(ctx);
  if (!initial || initial.stamp !== action.stamp) return staleResume();
  let current = await confirmResume(ctx, initial);
  if (!current) return staleResume();
  if (action.op === 'search') {
    return isResumeQuery(action.query) ? searchResume(ctx, current, action.query.trim()) : fail('unsupported', 'invalid resume query');
  }
  if (action.op === 'cancel') return cancelResume(ctx, current);

  const menu = current.snapshot.menu;
  const selected = menu.entries.find((entry) => entry.selected);
  if (!selected) return staleResume();
  const start = Number(selected.key);
  if (action.op === 'move' && action.direction !== 'up' && action.direction !== 'down') return fail('unsupported', 'invalid resume direction');
  const target = action.op === 'select' ? Number(action.option) : start + (action.direction === 'up' ? -1 : 1);
  if (action.op === 'select' && !menu.entries.some((entry) => entry.key === action.option)) return staleResume();
  if (target < 1 || target > current.snapshot.total) return done(current.screen);
  if (ctx.agent === 'claude' && menu.canClear) {
    const before = current;
    await press(ctx, '\x1b[B');
    const browse = await afterResumeKey(ctx, before, (view) => sameClaudeSearchResults(before.snapshot, view.snapshot));
    if (!browse) return staleResume();
    current = browse;
  }
  const step = target > start ? 1 : -1;
  for (let row = start; row !== target; row += step) {
    const before = current;
    await press(ctx, step > 0 ? '\x1b[B' : '\x1b[A');
    const next = await afterResumeKey(ctx, before, (view) =>
      resumeMoved(before, view, String(row + step), action.op === 'move'));
    if (!next) return staleResume();
    current = next;
  }
  if (action.op === 'move') return done(current.screen);

  const fresh = await confirmResume(ctx, current);
  if (!fresh || !fresh.snapshot.menu.entries.some((entry) =>
    entry.selected && entry.key === action.option)) return staleResume();
  await press(ctx, ctx.profile.keys.submit);
  const after = await resumeClosed(ctx);
  if (!after) return staleResume();
  if (ctx.agent === 'codex') forgetCodexTranscript(ctx.pane);
  return done(after);
}

async function resumeClosed(ctx: Ctx): Promise<ScreenState | undefined> {
  for (let i = 0; i < Math.ceil(MENU_MS / STEP_MS); i++) {
    await ctx.src.sleep(STEP_MS);
    const { screen } = await peekResume(ctx);
    if (ctx.moved) return;
    if (atInput(screen)) return screen;
    if (screen.kind !== 'unknown' && screen.menu !== 'resume') return;
  }
}

async function prompt(ctx: Ctx, action: Extract<ChatAction, { kind: 'prompt' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  if (!atInput(screen)) return fail('stale', 'agent is not at its input line');
  const text = typeof action.text === 'string' ? action.text.replace(/\s+$/u, '') : '';
  if (text.trim() === '') return fail('unsupported', 'empty prompt');
  if (screen.input) {
    if (action.over !== true) return fail('stale', 'agent input line already has text');
    // Стирание строки у работающего агента — это его клавиша прерывания.
    if (screen.kind !== 'idle') return fail('busy', 'agent is working: its input line cannot be cleared now');
    const cleared = await clearInput(ctx);
    if (!cleared) return fail('stale', 'agent input line did not clear');
  }
  // Список упоминаний открывается с задержкой, и при нём клавиша очереди вставляет
  // выбранное: такой текст работающему агенту не шлём вовсе.
  if (screen.kind === 'working' && profile.keys.queue !== undefined && profile.screen.mention?.test(text)) {
    return fail(
      'busy',
      'agent is working: a message ending with an @mention can be sent when the agent finishes its turn',
    );
  }
  await ctx.src.paste(ctx.session, text, ctx.pane);
  // У рамки `border` (opencode) строки разговора неотличимы от строки ввода, и `input`
  // всегда пуст: вставку подтверждает сам экран — агент остался у строки ввода.
  const typed = await until(ctx, (s) => atInput(s) && (profile.screen.box === 'border' || !!s.input));
  if (!typed.met) {
    // Экран после вставки не узнан: стирать по нему нечем, вслепую клавиши не идут.
    const left = profile.keys.queue !== undefined && screen.kind === 'working' && !atInput(typed.screen);
    return fail(
      'stale',
      `pasted text did not show up in the agent input line${left ? '; it may be left in the agent input line' : ''}`,
    );
  }
  // Работающему агенту запрос ставится в очередь клавишей профиля, если она у него своя.
  // Экран перечитывается прямо перед клавишей: она идёт, только если на нём по-прежнему
  // строка ввода с тем самым текстом, что подтвердил вставку. Всплывший в этот миг диалог
  // (запрос разрешения) клавишу отправки не получает.
  let working: boolean;
  if (profile.keys.queue !== undefined) {
    const checked = await checkLists(ctx, typed.screen.input ?? '');
    if (typeof checked !== 'boolean') return checked;
    working = checked;
  } else {
    const fresh = await peek(ctx);
    if (!atInput(fresh) || fresh.input !== typed.screen.input) return fail('stale', CHANGED_AFTER_PASTE);
    working = fresh.kind === 'working';
  }
  // Работающему: обычный текст — клавишей уточнения (сразу в идущий ход), если она у
  // профиля есть; слэш-команда и агент без такой клавиши — клавишей очереди.
  const steer = working && !text.startsWith('/') ? profile.keys.steer : undefined;
  const queue = steer ?? (working ? profile.keys.queue : undefined);
  // Отметка ставится до посылки: сорвавшаяся посылка могла дойти до панели.
  if (ctx.sent) ctx.sent.submitted = true;
  await press(ctx, queue ?? profile.keys.submit);
  if (ctx.agent === 'codex' && !ctx.file) forgetCodexTranscript(ctx.pane);
  if (queue === undefined) {
    const accepts = (s: ScreenState): boolean => !atInput(s) || !s.input;
    const after = text === '/resume'
      ? await until(ctx, (s) => s.menu === 'resume' || (accepts(s) && s.kind !== 'unknown'), MENU_MS)
      : await until(ctx, accepts);
    return done(after.screen);
  }
  // Клавиша очереди: успех — только узнанный экран со строкой ввода, и пустой. Иной экран
  // не доказывает, что сообщение встало в очередь.
  const sent = await until(ctx, (s) => atInput(s) && !s.input);
  if (sent.met) {
    // Клавиша уточнения: агент мог и отложить сообщение до следующего шага — тогда оно
    // стоит в его очереди, и «ушло в ход» говорить нельзя.
    const count = (s: ScreenState): number => Math.max(s.queued ?? 0, s.queue?.length ?? 0);
    const grew = count(sent.screen) > count(screen);
    return steer === undefined || grew ? done(sent.screen) : { ok: true, screen: sent.screen, steered: true };
  }
  if (!atInput(sent.screen)) {
    return fail(
      'stale',
      'after the queue key the agent is not at its input line: whether the message was queued is not confirmed',
    );
  }
  // Клавиша очереди текст не забрала. Строка до вставки была пуста — в ней только наше.
  const swept = await sweepInput(ctx, sent.screen);
  return fail(
    'stale',
    `the agent did not take the message; the pasted text ${swept ? 'was removed from' : 'is left in'} the agent input line`,
  );
}

const CHANGED_AFTER_PASTE =
  'the agent screen changed after the paste: the send key was not pressed; the pasted text may be left in the agent input line';

/** Сверка после вставки у агента с клавишей очереди: работает ли он (`true`) — либо отказ,
 *  если клавиша отправила бы не то, что набрано. Тогда вставленное убирается, клавиши
 *  отправки и очереди не идут. Отказ дают: список упоминаний над строкой; список команд,
 *  если набранное не та его строка, что будет исполнена (у работающего — не единственная
 *  строка целиком: только это измерено); у работающего — команда одним словом без списка
 *  (что делает там клавиша очереди, не измерено). */
async function checkLists(ctx: Ctx, pasted: string): Promise<boolean | ChatFailure> {
  const seen = await peekSeen(ctx);
  const input = seen.screen.input;
  // `pasted` — строка, что подтвердила вставку: к клавише в ней обязан стоять тот же текст.
  if (!atInput(seen.screen) || !input || input !== pasted) return fail('stale', CHANGED_AFTER_PASTE);
  const working = seen.screen.kind === 'working';
  const list = readPopup(seen.lines, ctx.profile);
  let why: string | undefined;
  if (readPicker(seen.lines, ctx.profile)) why = 'the agent shows a completion list at its input line';
  else if (list.length > 0) {
    // У работающего измерены два списка: единственная строка целиком и несколько строк с
    // указателем на набранной команде (тёзки длиннее стоят ниже) — клавиша очереди ставит
    // набранное как есть. У ожидающего клавиша отправки исполняет строку под указателем.
    const picked = `/${readPopupPick(seen.lines, ctx.profile) ?? ''}` === input;
    const exact = working ? picked && `/${list[0]!.name}` === input : picked;
    if (!exact) why = 'the agent shows a completion list at its input line and the text is not the command it would run';
  } else if (working && /^\/\S*$/u.test(input)) why = 'the agent is working and does not list this command';
  if (why === undefined) return working;
  const swept = await sweepInput(ctx, seen.screen);
  return fail(
    working ? 'busy' : 'stale',
    `${why}${working ? ': the command can be sent when the agent finishes its turn' : ''}; the pasted text ${swept ? 'was removed from' : 'is left in'} the agent input line`,
  );
}

/** Убирает текст из строки ввода агента клавишей `clearBusy` профиля: она стирает строку
 *  и работу не трогает. Нажатие идёт только по экрану со строкой ввода, и строка непуста;
 *  строк несколько — нажатий до двух на строку (текст, затем перенос). */
async function sweepInput(ctx: Ctx, from: ScreenState): Promise<boolean> {
  const key = ctx.profile.keys.clearBusy;
  if (key === undefined) return false;
  let now = from;
  const limit = 2 * (now.input ?? '').split('\n').length + 2;
  for (let i = 0; i < limit && atInput(now) && !!now.input; i++) {
    await press(ctx, key);
    await ctx.src.sleep(KEY_GAP_MS);
    now = await peek(ctx);
  }
  return atInput(now) && now.input === '';
}

/** Стирает строку ввода агента клавишами профиля. Только при непустой строке и только
 *  на ожидании ввода — это проверяет вызывающий. */
async function clearInput(ctx: Ctx): Promise<ScreenState | null> {
  for (const key of ctx.profile.keys.clearInput) {
    await press(ctx, key);
    await ctx.src.sleep(KEY_GAP_MS);
  }
  const after = await until(ctx, (s) => s.kind === 'idle' && s.input === '');
  return after.met ? after.screen : null;
}

async function takeInput(ctx: Ctx): Promise<ActResult> {
  const { screen } = ctx;
  if (!atInput(screen)) return fail('stale', 'agent is not at its input line');
  const taken = screen.input ?? '';
  if (taken === '') return { ok: true, screen, taken };
  if (screen.kind !== 'idle') return fail('busy', 'agent is working: its input line cannot be cleared now');
  const cleared = await clearInput(ctx);
  if (!cleared) return fail('stale', 'agent input line did not clear');
  return { ok: true, screen: cleared, taken };
}

/** Отправить очередь агента сейчас. Клавиши идут только по экрану, который сам их называет
 *  (`queueSend`): очередь под подписью, строка ввода пуста. Успех — экран со строкой ввода,
 *  где очередь стала короче; иначе, отправилась ли она, не подтверждено. */
async function sendNow(ctx: Ctx, action: Extract<ChatAction, { kind: 'send-now' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  if (!action.stamp || action.stamp !== screen.queueStamp) {
    return fail('stale', 'the agent queue has changed: a current queue stamp is required');
  }
  const keys = profile.keys.sendNow;
  if (keys === undefined) return fail('unsupported', 'agent has no key to send its queue now');
  if (!atInput(screen)) return fail('stale', 'agent is not at its input line');
  const count = (s: ScreenState): number => Math.max(s.queued ?? 0, s.queue?.length ?? 0);
  const had = count(screen);
  if (screen.queueSend !== true || had === 0) {
    return fail('stale', 'the agent screen shows no queue that can be sent now');
  }
  if (action.queued !== undefined && action.queued !== had) {
    return fail('stale', 'the agent queue has changed: it holds a different number of messages');
  }
  for (const key of keys) await press(ctx, key);
  const sent = await until(ctx, (s) => atInput(s) && count(s) < had);
  if (!sent.met) return fail('stale', 'the agent queue did not get shorter: whether it was sent is not confirmed');
  return done(sent.screen);
}

/** Возврат сообщения из очереди агента. Клавиша идёт только по экрану, который сам её
 *  называет (`queueEdit`): очередь с текстами, строка ввода пуста, вопроса в очереди нет.
 *  После клавиши экран обязан показать текст в строке ввода и очередь, ставшую короче
 *  ровно на возвращённое, а текст — начинаться так же, как сообщение в очереди: иначе в
 *  строке не оно (у Claude без очереди та же клавиша достаёт запрос из истории), и клавиш
 *  больше нет. Затем строка стирается клавишей `clearBusy`. */
async function unqueue(ctx: Ctx, action: Extract<ChatAction, { kind: 'unqueue' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  if (!action.stamp || action.stamp !== screen.queueStamp) {
    return fail('stale', 'the agent queue has changed: a current queue stamp is required');
  }
  const key = profile.keys.unqueue;
  if (key === undefined || profile.keys.clearBusy === undefined) {
    return fail('unsupported', 'agent has no key to take a message back from its queue');
  }
  if (!atInput(screen)) return fail('stale', 'agent is not at its input line');
  if (screen.input) return fail('stale', 'agent input line already has text');
  const queue = screen.queue ?? [];
  const scope = screen.queueEdit;
  if (scope === undefined || queue.length === 0) {
    return fail('stale', 'the agent screen shows no queued message that can be taken back');
  }
  if (action.queued !== undefined && action.queued !== queue.length) {
    return fail('stale', 'the agent queue has changed: it holds a different number of messages');
  }
  const left = scope === 'last' ? queue.length - 1 : 0;
  const wanted = scope === 'last' ? queue[queue.length - 1]! : queue[0]!;
  await press(ctx, key);
  const back = await until(ctx, (s) => atInput(s) && !!s.input && (s.queue?.length ?? s.queued ?? 0) === left);
  if (!back.met) {
    return fail('stale', 'the queued message did not come back to the agent input line: no more keys were sent');
  }
  const input = back.screen.input ?? '';
  if (!startsAlike(input, wanted.text, profile)) {
    return fail(
      'stale',
      'the text in the agent input line is not the queued message: it is left in the agent input line',
    );
  }
  // Очередь `all` нарисована целиком и без подстановок — её текст точнее строки ввода,
  // где большая вставка стоит заглушкой. Обрезанное сообщение читается из строки ввода.
  const whole = scope === 'all' && queue.every((item) => !item.cut);
  const taken = whole ? queue.map((item) => item.text).join('\n') : input;
  const swept = back.screen.kind === 'working' && (await sweepInput(ctx, back.screen));
  if (!swept) {
    return fail('stale', 'the message was taken back from the queue but is left in the agent input line');
  }
  return { ok: true, screen: await peek(ctx), taken };
}

/** Начинается ли текст строки ввода так же, как сообщение очереди: сравнивается первая
 *  строка сообщения без пробельных знаков — очередь и строка ввода переносят длинную
 *  строку в разных местах. Заглушка вставки на месте текста (`pasted` профиля) годится. */
function startsAlike(input: string, queued: string, profile: AgentProfile): boolean {
  const first = input.split('\n')[0] ?? '';
  if (profile.screen.pasted?.test(first) === true) return true;
  const bare = (text: string): string => text.replace(/\s+/gu, '');
  const head = bare(queued.split('\n')[0] ?? '');
  return head !== '' && bare(input).startsWith(head);
}

/** Команда агента: набрать в пустой строке, убедиться, что набралась она, отправить.
 *  `menu` — меню, которое команда обязана открыть: тогда ждём его. */
async function command(ctx: Ctx, name: string, menu?: string): Promise<ActResult> {
  const { screen, profile } = ctx;
  if (screen.kind === 'working') return fail('busy', 'agent is working');
  if (screen.kind !== 'idle') return fail('stale', 'agent is not at its input line');
  if (screen.input) return fail('stale', 'agent input line already has text');
  const line = `/${name}`;
  await press(ctx, line);
  const typed = await until(ctx, (s) => s.kind === 'idle' && s.input === line);
  if (!typed.met) return fail('stale', `command ${line} did not show up in the agent input line`);
  if (ctx.sent) ctx.sent.submitted = true;
  await press(ctx, profile.keys.submit);
  // Меню не открылось — отвечаем фактическим экраном: открылось ли, решает вызывающий.
  const after = menu
    ? await until(ctx, (s) => s.kind === 'menu' && (s.menu === menu || s.native?.command === menu), MENU_MS)
    : await until(ctx, (s) => differs(s, typed.screen));
  return done(after.screen);
}

async function openNative(ctx: Ctx, name: NativeCommand): Promise<ActResult> {
  const slash = NATIVE_SLASH[ctx.agent][name];
  if (!slash) return fail('unsupported', 'this command is not available for this agent');
  if (!await pinNativeProcess(ctx)) return fail('stale', 'the CLI process could not be identified');
  const typed = ctx.agent === 'codex' && name === 'mcp' ? 'mcp verbose' : slash;
  const result = await command(ctx, typed, ['model', 'permissions', 'tasks', 'rewind'].includes(name) ? name : undefined);
  return finishNative(ctx, name, result);
}

async function pinNativeProcess(ctx: Ctx): Promise<boolean> {
  if (ctx.src.resumeProcess && ctx.process !== undefined) {
    ctx.agentProcess = await ctx.src.resumeProcess(ctx.process, ctx.agent).catch(() => undefined);
    if (!ctx.agentProcess) return false;
  }
  ctx.nativePinned = true;
  return true;
}

async function finishNative(ctx: Ctx, name: NativeCommand, result: ActResult): Promise<ActResult> {
  if (!result.ok) return result;
  if (name === 'new' || name === 'fork') {
    const after = await until(ctx, (screen) => screen.kind === 'idle' && !screen.input &&
      (name !== 'new' || !!readNativeReport(ctx.lines, ctx.agent, 'new')), MENU_MS);
    if (!after.met) return fail('stale', 'the agent did not confirm the conversation change');
    if (name === 'fork' && !await commandReport(ctx, name)) return fail('stale', 'the agent did not confirm the conversation branch');
    if (ctx.agent === 'codex') forgetCodexTranscript(ctx.pane);
    return { ok: true, screen: after.screen, historyChanged: true };
  }
  if (!result.screen.native && ['status', 'usage', 'context', 'mcp'].includes(name)) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const after = await peek(ctx);
      if (ctx.moved) return fail('stale', 'the CLI process changed during the command');
      if (after.native) return done(after);
      if (atInput(after) && !after.input) {
        const report = await commandReport(ctx, name);
        if (report) return done({ ...after, native: { ...report.menu, stamp: nativeStamp(ctx, report) } });
      }
      await ctx.src.sleep(STEP_MS);
    }
  }
  return result;
}

async function commandReport(ctx: Ctx, name: NativeCommand): Promise<NativeSnapshot | undefined> {
  const shot = await (ctx.src.captureReport ?? ctx.src.capture)(ctx.session);
  if (shot.pane !== ctx.pane || shot.command !== ctx.command || shot.process !== ctx.process) {
    ctx.moved = true;
    return;
  }
  if (ctx.src.resumeProcess && ctx.process !== undefined &&
      await ctx.src.resumeProcess(ctx.process, ctx.agent).catch(() => undefined) !== ctx.agentProcess) {
    ctx.moved = true;
    return;
  }
  return readNativeReport(shot.lines, ctx.agent, name);
}

/** Режим: клавиша цикла до нужного, с проверкой экраном после каждого нажатия и не
 *  больше числа режимов профиля. Нажатие, после которого режим не сменился, — последнее.
 *  Цикл может пройти через режим, которого в профиле нет (подвал у строки ввода есть, а
 *  известного режима в нём нет): нажатия продолжаются в том же пределе. Остановились в
 *  таком режиме — отказ, который его называет, а не успех. */
async function mode(ctx: Ctx, to: unknown): Promise<ActResult> {
  const { profile } = ctx;
  if (!profile.modes.some((m) => m.id === to)) return fail('unsupported', 'agent has no such mode');
  const outside = (lines: string[]): ChatFailure => {
    const name = readModeName(lines, profile);
    return fail(
      'stale',
      `agent is in a mode outside the profile${name ? `: «${name}»` : ' (its footer names no known mode)'}; switch it in the terminal`,
    );
  };
  let now = ctx.screen;
  let lines = ctx.lines;
  if (!atInput(now)) return fail('stale', 'agent mode is not readable on screen');
  if (now.mode === undefined) return outside(lines);
  for (let i = 0; i < profile.modes.length && now.mode !== to; i++) {
    const before = now.mode;
    await press(ctx, profile.keys.modeCycle);
    // Известный режим, отличный от прежнего, — шаг подтверждён. Режим вне профиля
    // подтверждают два одинаковых кадра подряд: один мог быть кадром перерисовки.
    let seen: Seen = { screen: UNKNOWN, invite: undefined, lines: [] };
    let met = false;
    for (let left = Math.ceil(SETTLE_MS / STEP_MS); left > 0 && !met; left--) {
      await ctx.src.sleep(STEP_MS);
      const next = await peekSeen(ctx);
      const s = next.screen;
      if (s.native?.command === 'notice') return done(s);
      if (atInput(s) && s.mode !== undefined) met = s.mode !== before;
      else if (atInput(s) && before !== undefined) met = atInput(seen.screen) && sameLines(next.lines, seen.lines);
      seen = next;
    }
    if (!atInput(seen.screen)) return fail('stale', 'agent screen changed while switching the mode');
    now = seen.screen;
    lines = seen.lines;
    if (!met) break;
  }
  if (now.mode === undefined) return outside(lines);
  return done(now);
}

/** Ожидающий вопрос: агент говорит о нём приглашением и показывает по клавише. Клавишу
 *  называет приглашение, которое сейчас на экране; идёт она один раз. Обычное
 *  приглашение обязано открыть вопрос — иначе отказ. Приглашение `anyScreen`: после
 *  клавиши ждём устоявшийся экран и отдаём его как есть — вопрос, иной экран или
 *  неузнанный (чат покажет его окошком терминала); ни повторных, ни возвратных клавиш.
 *  Приглашение осталось на месте прежним — клавиша не сработала, `stale`. */
async function showQuestion(ctx: Ctx): Promise<ActResult> {
  const { screen, profile, invite } = ctx;
  if (!atInput(screen) || screen.pending !== true || !invite) {
    return fail('stale', 'no pending question on the agent screen');
  }
  const key = profile.keys[invite.key];
  if (key === undefined) return fail('unsupported', 'agent has no key to show a pending question');
  const sign = profile.screen.pending?.find((item) => item.key === invite.key);
  await press(ctx, key);
  const isQuestion = (s: ScreenState): boolean =>
    (s.kind === 'question' || s.kind === 'permission') && s.question !== undefined;
  if (sign?.anyScreen !== true) {
    const opened = await until(ctx, isQuestion);
    return opened.met ? done(opened.screen) : fail('stale', 'the pending question did not open');
  }
  let last: Seen = { screen: UNKNOWN, invite: undefined, lines: [] };
  let calm = 0;
  for (let i = Math.ceil(SETTLE_MS / STEP_MS); i > 0; i--) {
    await ctx.src.sleep(STEP_MS);
    const now = await peekSeen(ctx);
    if (isQuestion(now.screen)) return done(now.screen);
    calm = sameLines(now.lines, last.lines) ? calm + 1 : 0;
    last = now;
    // Приглашения прежнего вида нет, и экран перестал меняться — он и есть ответ.
    if (!sameInvite(now.invite, invite) && calm >= CALM_STEPS) break;
  }
  if (sameInvite(last.invite, invite)) return fail('stale', 'the pending question prompt did not change');
  return done(last.screen);
}

function sameInvite(a: PendingInvite | undefined, b: PendingInvite): boolean {
  return a !== undefined && a.key === b.key && a.count === b.count;
}

function sameLines(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/** Переход к шагу полосы над вопросом: по клавише на шаг, после каждой экран обязан
 *  показать соседний шаг той же полосы — иначе остановка. */
async function step(ctx: Ctx, action: Extract<ChatAction, { kind: 'step' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  const question = screen.question;
  if (screen.kind !== 'question' || !question) return fail('stale', 'no question on the agent screen');
  if (typeof action.stamp !== 'string' || action.stamp !== question.stamp) {
    return fail('stale', 'the question on the agent screen is a different one');
  }
  const { stepNext, stepPrev } = profile.keys;
  const names = question.steps?.map((item) => item.label);
  if (!names || question.step === undefined || stepNext === undefined || stepPrev === undefined) {
    return fail('unsupported', 'this question has no steps to move between');
  }
  if (!Number.isInteger(action.to) || action.to < 1 || action.to > names.length) {
    return fail('unsupported', 'no such step in the question');
  }
  const bar = names.join('\u0000');
  let now = question.step;
  let last = screen;
  while (now !== action.to) {
    const next = now + (action.to > now ? 1 : -1);
    await press(ctx, action.to > now ? stepNext : stepPrev);
    const moved = await until(
      ctx,
      (s) =>
        s.kind === 'question' &&
        s.question?.step === next &&
        s.question.steps?.map((item) => item.label).join('\u0000') === bar,
    );
    if (!moved.met) return fail('stale', 'the agent screen did not follow the step');
    now = next;
    last = moved.screen;
  }
  return done(last);
}

/** Одна отметка вопроса с несколькими отметками. Замер 16.11.2026 (Claude 2.1.325): цифра
 *  ставит и снимает отметку, не сдвигая указатель, но только пока указатель стоит на
 *  обычном варианте — на строке своего варианта цифра становится его текстом, на строках
 *  ниже вариантов не делает ничего. Поэтому указатель сначала уводится стрелкой вверх.
 *  Свой вариант (`text`): указатель ведётся на его строку, прежний текст стирается,
 *  новый набирается — отметку строка получает сама. Вопрос остаётся на экране. */
async function mark(ctx: Ctx, action: Extract<ChatAction, { kind: 'mark' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  const question = screen.question;
  if (screen.kind !== 'question' || !question) return fail('stale', 'no question on the agent screen');
  if (typeof action.stamp !== 'string' || action.stamp !== question.stamp) {
    return fail('stale', 'the question on the agent screen is a different one');
  }
  const { optionUp, optionDown } = profile.keys;
  if (!question.multi || !MULTI_FLOW[ctx.agent] || optionUp === undefined || optionDown === undefined) {
    return fail('unsupported', 'this question takes a single answer');
  }
  const option = question.options.find((o) => o.key === action.option && o.checked !== undefined);
  if (!option || (action.text === undefined) === (option.free === true)) {
    return fail('unsupported', 'no such option in the question');
  }
  const same = (s: ScreenState): boolean => s.kind === 'question' && s.question?.stamp === question.stamp;
  const stopped = (): ActResult => fail('stale', 'the agent screen did not follow the mark');
  const plain = (s: ScreenState): boolean => {
    const at = s.question?.options.find((o) => o.selected);
    return !!at && !at.free && at.checked !== undefined;
  };
  // Указатель — на обычный вариант: с него работают и цифра, и стрелка вниз.
  let now = screen;
  // Своему варианту годится и его собственная строка.
  const there = (s: ScreenState): boolean => plain(s) || (action.text !== undefined && freeOf(s)?.selected === true);
  for (let left = question.options.length + 2; !there(now); left--) {
    if (left === 0) return stopped();
    const was = selectedKey(now);
    await press(ctx, optionUp);
    const moved = await until(ctx, (s) => same(s) && selectedKey(s) !== was);
    if (!moved.met) return stopped();
    now = moved.screen;
  }

  if (action.text === undefined) {
    // Отметку сверяем со свежим экраном: пока вели указатель, её могли сменить в терминале.
    if (now.question!.options.find((o) => o.key === option.key)?.checked === action.on) return done(now);
    await press(ctx, option.key);
    const marked = await until(
      ctx,
      (s) => same(s) && s.question!.options.find((o) => o.key === option.key)?.checked === action.on,
    );
    return marked.met ? done(marked.screen) : stopped();
  }

  const text = action.text
    .replace(/\s*[\r\n]+\s*/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  const blank = (s: ScreenState): boolean => profile.screen.free.test(freeOf(s)?.label ?? '');
  for (let left = question.options.length; freeOf(now)?.selected !== true; left--) {
    if (left === 0) return stopped();
    const was = selectedKey(now);
    await press(ctx, optionDown);
    const moved = await until(ctx, (s) => same(s) && selectedKey(s) !== was);
    if (!moved.met) return stopped();
    now = moved.screen;
  }
  // Прежний текст стирается по знаку, каждый знак ждёт экрана. Курсор в строке, на которую
  // пришли стрелкой, стоит в начале текста (замер): Backspace там пуст, сначала — End.
  if (!blank(now)) await press(ctx, '\x1b[F');
  let misses = 0;
  for (let left = [...(freeOf(now)?.label ?? '')].length * 2 + 6; !blank(now); left--) {
    if (left === 0 || misses === 3) return stopped();
    const was = freeOf(now)!.label;
    await press(ctx, '\x7f');
    const cut = await until(ctx, (s) => same(s) && freeOf(s)?.selected === true && freeOf(s)!.label !== was, 600);
    misses = cut.met ? 0 : misses + 1;
    if (cut.met) now = cut.screen;
  }
  if (text === '') return done(now);
  await press(ctx, text);
  const typed = await until(ctx, (s) => same(s) && freeOf(s)?.selected === true && !blank(s));
  return typed.met ? done(typed.screen) : stopped();
}

async function answer(ctx: Ctx, action: Extract<ChatAction, { kind: 'answer' }>): Promise<ActResult> {
  const { screen, profile } = ctx;
  const question = screen.question;
  if ((screen.kind !== 'question' && screen.kind !== 'permission') || !question) {
    return fail('stale', 'no question on the agent screen');
  }
  // Отпечаток считает распознавание по свежему экрану; здесь он только сравнивается.
  if (typeof action.stamp !== 'string' || action.stamp !== question.stamp) {
    return fail('stale', 'the question on the agent screen is a different one');
  }
  const same = (s: ScreenState): boolean => s.kind === screen.kind && s.question?.stamp === question.stamp;
  const stopped = (): ActResult => fail('stale', 'the agent screen did not follow the answer step');
  // Ответ принят, когда вопроса на экране больше нет, а сам экран узнан: кадр посреди
  // перерисовки не успех — ждём следующий; не дождались — отказ.
  const gone = async (): Promise<ActResult> => {
    const after = await until(ctx, (s) => !same(s) && s.kind !== 'unknown');
    return after.met ? done(after.screen) : stopped();
  };

  if (question.field !== undefined) {
    // Вопрос без вариантов: текст набирается прямо в поле ответа, клавиша отправки отвечает.
    const text =
      typeof action.text === 'string'
        ? action.text
            .replace(/\s*[\r\n]+\s*/g, ' ')
            // eslint-disable-next-line no-control-regex
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .trim()
        : '';
    if (text === '') return fail('unsupported', 'this question takes a text answer');
    // Набранное в поле до нас не дополняем.
    if (question.field !== '') return fail('stale', 'the answer field already has text');
    await press(ctx, text);
    const typed = await until(ctx, (s) => same(s) && !!s.question!.field);
    if (!typed.met) return stopped();
    await press(ctx, profile.keys.submit);
    return gone();
  }

  if (action.text !== undefined) {
    // Свой ответ: клавиша свободного варианта ставит на него указатель, текст набирается
    // в его строке, клавиша отправки отвечает.
    const free = question.options.find((o) => o.free);
    const noted = free ? undefined : notesOf(ctx);
    if ((!free && !noted) || question.multi) return fail('unsupported', 'this question takes no free-text answer');
    const target = free ?? question.options[question.options.length - 1]!;
    if (action.option !== undefined && action.option !== target.key) {
      return fail('unsupported', 'free text goes with the free-text option only');
    }
    const text =
      typeof action.text === 'string'
        ? action.text
            .replace(/\s*[\r\n]+\s*/g, ' ')
            // eslint-disable-next-line no-control-regex
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .trim()
        : '';
    if (text === '') return fail('unsupported', 'empty answer');
    if (!free) {
      // Свой ответ заметкой (Codex): указатель стрелкой до последнего варианта, клавиша
      // заметки открывает поле, текст набирается в нём, клавиша отправки отвечает.
      const { optionDown, notes: notesKey } = profile.keys;
      if (optionDown === undefined || notesKey === undefined) {
        return fail('unsupported', 'this question takes no free-text answer');
      }
      const keys = question.options.map((o) => o.key);
      const at = (s: ScreenState): number => keys.indexOf(selectedKey(s) ?? '');
      const last = keys.length - 1;
      if (question.notes !== undefined) {
        // Поле уже открыто: набранное до нас не дополняем, чужой вариант не трогаем.
        if (question.notes !== '') return fail('stale', 'the notes field already has text');
        if (at(screen) !== last) return fail('stale', 'the notes field is open on another option');
      } else {
        let now = at(screen);
        if (now < 0) return fail('stale', 'no pointer in the question');
        while (now < last) {
          const next = now + 1;
          await press(ctx, optionDown);
          const moved = await until(ctx, (s) => same(s) && s.question!.notes === undefined && at(s) === next);
          if (!moved.met) return stopped();
          now = next;
        }
        await press(ctx, notesKey);
        const opened = await until(ctx, (s) => same(s) && s.question!.notes === '' && at(s) === last);
        if (!opened.met) return stopped();
      }
      await press(ctx, text);
      const typed = await until(ctx, (s) => same(s) && !!s.question!.notes && at(s) === last);
      if (!typed.met) return stopped();
      await press(ctx, profile.keys.submit);
      return gone();
    }
    let label = free.label;
    if (free.selected) {
      // Указатель уже на свободном варианте: цифра стала бы текстом. Набранное там
      // до нас не дополняем.
      const blankLabel =
        profile.screen.free.test(label) || profile.screen.dialogs.some((d) => d.freeLast?.test(label) === true);
      if (!blankLabel) return fail('stale', 'the free-text answer already has text');
    } else {
      await press(ctx, free.key);
      const at = await until(ctx, (s) => same(s) && freeOf(s)?.selected === true);
      if (!at.met) return stopped();
      label = freeOf(at.screen)!.label;
    }
    await press(ctx, text);
    const typed = await until(ctx, (s) => {
      const now = freeOf(s);
      return same(s) && now?.selected === true && now.label !== label;
    });
    if (!typed.met) return stopped();
    await press(ctx, profile.keys.submit);
    return gone();
  }

  if (action.options !== undefined) {
    // Несколько отметок: цифра ставит и снимает отметку, затем переход к экрану
    // подтверждения и отправка на нём. Каждый шаг ждёт подтверждения экраном.
    const flow = MULTI_FLOW[ctx.agent];
    if (!question.multi || !flow) return fail('unsupported', 'this question takes a single answer');
    const marks = question.options.filter((o) => o.checked !== undefined && !o.free);
    if (!Array.isArray(action.options) || action.options.some((key) => !marks.some((o) => o.key === key))) {
      return fail('unsupported', 'no such option in the question');
    }
    for (const option of marks) {
      const wanted = action.options.includes(option.key);
      if (option.checked === wanted) continue;
      await press(ctx, option.key);
      const marked = await until(
        ctx,
        (s) => same(s) && s.question!.options.find((o) => o.key === option.key)?.checked === wanted,
      );
      if (!marked.met) return stopped();
    }
    await press(ctx, flow.next);
    // В серии вопросов та же клавиша ведёт к следующему шагу: ответы не отправляются
    // сами — шаг отправки человек видит и подтверждает отдельно.
    if ((question.steps?.filter((item) => !item.submit).length ?? 0) > 1) {
      const moved = await until(ctx, (s) => !same(s) && s.kind === 'question' && s.question?.step !== undefined);
      return moved.met ? done(moved.screen) : stopped();
    }
    const submitOf = (s: ScreenState): ScreenOption | undefined =>
      s.kind === 'question' && s.question && s.question.stamp !== question.stamp && !s.question.multi
        ? s.question.options.find((o) => flow.submit.test(o.label))
        : undefined;
    const review = await until(ctx, (s) => submitOf(s) !== undefined);
    if (!review.met) return stopped();
    await press(ctx, submitOf(review.screen)!.key);
    const reviewStamp = review.screen.question!.stamp;
    const sent = await until(ctx, (s) => s.question?.stamp !== reviewStamp && s.kind !== 'unknown');
    return sent.met ? done(sent.screen) : stopped();
  }

  const option = question.options.find((o) => o.key === action.option);
  if (!option) return fail('unsupported', 'no such option in the question');
  if (option.free) return fail('unsupported', 'the free-text option needs a text');
  if (question.multi) return fail('unsupported', 'this question takes several marks');
  if (question.byPointer) {
    // Цифра здесь не отвечает: указатель ведут стрелками до варианта — каждый шаг
    // подтверждает экран, — затем клавиша отправки.
    const { optionDown, optionUp } = profile.keys;
    const keys = question.options.map((o) => o.key);
    const want = keys.indexOf(option.key);
    let now = keys.indexOf(selectedKey(screen) ?? '');
    if (now < 0) return fail('stale', 'no pointer in the question');
    while (now !== want) {
      const key = now < want ? optionDown : optionUp;
      if (key === undefined) return fail('unsupported', 'agent has no key to move the pointer in a question');
      const next = now < want ? now + 1 : now - 1;
      await press(ctx, key);
      const moved = await until(ctx, (s) => same(s) && keys.indexOf(selectedKey(s) ?? '') === next);
      if (!moved.met) return stopped();
      now = next;
    }
    await press(ctx, profile.keys.submit);
    return gone();
  }
  // Цифра варианта отвечает сразу, без клавиши отправки.
  await press(ctx, option.key);
  return gone();
}

/** Поле заметки для своего ответа: вопрос на экране его допускает (`freeText` ставит
 *  распознавание по измеренным подсказкам), и профиль знает, как оно устроено. */
function notesOf(ctx: Ctx): NotesSign | undefined {
  const { screen, profile } = ctx;
  if (screen.question?.freeText !== true) return undefined;
  return profile.screen.dialogs.find((d) => d.kind === screen.kind && d.notes)?.notes;
}

function selectedKey(screen: ScreenState): string | undefined {
  return screen.question?.options.find((o) => o.selected)?.key;
}

function freeOf(screen: ScreenState): ScreenOption | undefined {
  return screen.question?.options.find((o) => o.free);
}

function done(screen: ScreenState): ActResult {
  return { ok: true, screen };
}

function fail(reason: string, detail: string): ChatFailure {
  return { ok: false, reason, detail };
}

/** Причина сбоя для ответа клиенту: без командной строки запуска (в ней едет текст
 *  запроса) и не длиннее пары строк — общий разбор в `tmux-run`. */
function describe(err: unknown): string {
  return failureReason(err);
}

const queues = new Map<string, Promise<unknown>>();

/** Действия одного ключа — по очереди. */
function serial<T>(key: string, job: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(job, job);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

function withDefaults(over?: Partial<LiveSources>): LiveSources & { activity: NonNullable<LiveSources['activity']> } {
  const home = over?.home ?? os.homedir();
  const socketName = over?.socketName;
  return {
    home,
    socketName,
    capture: over?.capture ?? ((session) => capturePane(session, socketName)),
    captureReport: over?.captureReport ?? (over?.capture ? undefined : ((session) => capturePane(session, socketName, 200))),
    send: over?.send ?? ((session, bytes, pane) => sendKeys(session, socketName, bytes, pane)),
    paste: over?.paste ?? ((session, text, pane) => pasteText(session, socketName, text, pane)),
    seen: over?.seen ?? ((session) => clearBell(session, socketName)),
    resolve: over?.resolve ?? ((pane) => resolvePane(pane, { home, socketName })),
    resumeProcess: over?.resumeProcess ?? (over?.capture ? undefined : resumeProcess),
    version: over?.version ?? agentInfo,
    activity: over?.activity ?? structuredActivity,
    sleep: over?.sleep ?? ((ms) => new Promise((wake) => setTimeout(wake, ms))),
    now: over?.now ?? (() => performance.now()),
  };
}

const infoCache = new Map<string, { size: number; mtimeMs: number; info: AgentInfo }>();
const INFO_CACHE_MAX = 64;

/** Версия запущенного агента по процессу: ключ — pid клиента и время его старта (pid
 *  оболочки панели не меняется, когда агента в ней перезапускают). Помнится и «версии
 *  путь не назвал»: исполняемый файл процесса за его жизнь не меняется. */
const versionCache = new Map<string, string | undefined>();
const VERSION_CACHE_MAX = 64;
/** Сколько каталогов вверх от исполняемого файла ищется `package.json` пакета codex. */
const PACKAGE_DEPTH = 8;
/** О каких запасных версиях уже сказано в логе. */
const sourceNoted = new Set<string>();

/** Версия в пути исполняемого файла Codex: сегмент `X.Y.Z` (хвост вроде `.upgrading` или
 *  `-aarch64-apple-darwin` отбрасывается), стоящий после сегмента с именем codex, — так
 *  кладут Homebrew (`Caskroom/codex/0.167.0/bin/codex`) и автономная установка
 *  (`.codex/packages/…/releases/0.167.0-…/bin/codex`). Сегмент до имени codex — версия
 *  чего-то чужого (node в пути пакета npm) и не берётся. */
export function versionFromPath(file: string): string | undefined {
  const parts = file.split('/');
  if (!/^codex/i.test(parts.at(-1) ?? '')) return undefined;
  let named = false;
  let version: string | undefined;
  for (const part of parts.slice(0, -1)) {
    const found = /^(\d+\.\d+\.\d+)(?:[.+-].*)?$/.exec(part);
    if (found && named) version = found[1];
    else if (/codex/i.test(part)) named = true;
  }
  return version;
}

/** Путь версии не несёт (пакет npm): версия ближайшего вверх по пути `package.json`,
 *  чей пакет называется codex. */
async function versionFromPackage(file: string): Promise<string | undefined> {
  let dir = path.dirname(file);
  for (let depth = 0; depth < PACKAGE_DEPTH; depth++) {
    try {
      const pkg = field(JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8')));
      const version = /^\d+\.\d+\.\d+/.exec(typeof pkg?.version === 'string' ? pkg.version : '')?.[0];
      if (version && typeof pkg?.name === 'string' && /(?:^|\/)codex(?:$|-)/.test(pkg.name)) return version;
    } catch {
      // Файла нет или он не разобрался — смотрим каталогом выше.
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return undefined;
}

/** Версия Codex, запущенного в панели: по исполняемому файлу его процесса. `codex --version`
 *  не зовётся намеренно — файл по этому пути обновление могло уже заменить. */
async function runningCodex(where: VersionPlace): Promise<string | undefined> {
  const sources = { home: where.home, socketName: where.socketName, ...where.sources };
  for (const row of await codexClients(where.pane, sources)) {
    const key = `${row.pid}:${row.startedAt.getTime()}`;
    let version = versionCache.get(key);
    if (!versionCache.has(key)) {
      const file = await processExecutable(row.pid, sources);
      // Процесс успел выйти — помнить нечего.
      if (file === undefined) continue;
      version = versionFromPath(file) ?? (await versionFromPackage(file));
      if (versionCache.size >= VERSION_CACHE_MAX) versionCache.clear();
      versionCache.set(key, version);
    }
    if (version !== undefined) return version;
  }
  return undefined;
}

export function clearVersionCache(): void {
  versionCache.clear();
  sourceNoted.clear();
}

/** Запасной источник версии назван в логе один раз на сессию и версию: плашка «не
 *  проверено» по такой версии может говорить о программе, которая уже не запущена. */
function noteSource(session: string, agent: AgentId, info: AgentInfo): void {
  if (info.source !== 'transcript' || info.version === undefined) return;
  const key = `${session}\u0000${agent}\u0000${info.version}`;
  if (sourceNoted.has(key)) return;
  if (sourceNoted.size >= VERSION_CACHE_MAX) sourceNoted.clear();
  sourceNoted.add(key);
  console.warn(
    `session ${session}: ${agent} version ${info.version} is taken from the transcript, the running program did not name one`,
  );
}

/** Версия и модель агента. Версия — у запущенной программы: у Claude это команда панели
 *  (процесс назван номером версии), у Codex — исполняемый файл клиента в панели `where`.
 *  Версия из транскрипта — запасная и помечена `source: 'transcript'`: у Codex это
 *  `cli_version` первой строки, то есть версия, которой поток был создан. Модель — из
 *  транскрипта. Экран опрашивается раз в секунду, поэтому чтение файла помнится, пока он
 *  не изменился, а версия программы — пока жив её процесс. */
export async function agentInfo(
  agent: AgentId,
  file: string | undefined,
  command: string,
  where?: VersionPlace,
): Promise<AgentInfo> {
  const running =
    agent === 'claude'
      ? /^\d+\.\d+\.\d+$/.exec(command)?.[0]
      : where && (await runningCodex(where).catch(() => undefined));
  let info: AgentInfo = {};
  if (file)
    try {
      const stat = await fsp.stat(file);
      const cached = infoCache.get(file);
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) info = cached.info;
      else {
        info = await readInfo(agent, file, stat.size);
        if (infoCache.size >= INFO_CACHE_MAX) infoCache.clear();
        infoCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, info });
      }
    } catch {
      info = {};
    }
  if (running) return { ...info, version: running, source: 'process' };
  return info.version === undefined ? info : { ...info, source: 'transcript' };
}

async function readInfo(agent: AgentId, file: string, size: number): Promise<AgentInfo> {
  const handle = await fsp.open(file, 'r');
  try {
    const chunk = async (from: number, length: number): Promise<string> => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, from);
      return buf.subarray(0, bytesRead).toString('utf8');
    };
    const start = Math.max(0, size - TAIL_BYTES);
    const rows = (await chunk(start, size - start)).split('\n');
    // Первая строка хвоста начата не с начала — она битая.
    if (start > 0) rows.shift();
    let version: string | undefined;
    let model: string | undefined;
    if (agent === 'codex') {
      const meta = record((await chunk(0, Math.min(size, HEAD_BYTES))).split('\n')[0] ?? '');
      const cli = field(meta?.payload)?.cli_version;
      if (meta?.type === 'session_meta' && typeof cli === 'string') version = cli;
    }
    // Версию Codex называет только голова файла — в хвосте ищется одна модель.
    const more = (): boolean => model === undefined || (agent === 'claude' && version === undefined);
    for (let i = rows.length - 1; i >= 0 && more(); i--) {
      const rec = record(rows[i]!);
      if (!rec) continue;
      if (agent === 'claude') {
        if (version === undefined && typeof rec.version === 'string') version = rec.version;
        const named = rec.type === 'assistant' ? field(rec.message)?.model : selectedClaudeModel(rec, rows[i - 1]);
        // «<synthetic>» — запись об ошибке, а не ответ модели.
        if (model === undefined && typeof named === 'string' && !named.startsWith('<')) model = named;
      } else {
        const named = rec.type === 'turn_context' ? field(rec.payload)?.model : undefined;
        if (typeof named === 'string') model = named;
      }
    }
    const known = model === undefined ? undefined : profileOf(agent).models.find((m) => m.match.test(model!));
    return {
      ...(version === undefined ? {} : { version }),
      ...(model === undefined ? {} : { model: known?.label ?? model }),
    };
  } finally {
    await handle.close();
  }
}

function selectedClaudeModel(rec: Record<string, unknown>, previous: string | undefined): string | undefined {
  if (rec.type !== 'user' || rec.isSidechain || typeof rec.parentUuid !== 'string') return undefined;
  const content = field(rec.message)?.content;
  if (typeof content !== 'string' || !content.startsWith('<local-command-stdout>Set model to ')) return undefined;
  const command = record(previous ?? '');
  const input = field(command?.message)?.content;
  if (command?.type !== 'user' || command.uuid !== rec.parentUuid || typeof input !== 'string' || !input.startsWith('<command-name>/model</command-name>')) return undefined;
  return /^<local-command-stdout>Set model to `([\w .[\]/-]{1,120})`(?: for this session only| and saved as your default for new sessions)?<\/local-command-stdout>$/.exec(content)?.[1];
}

function record(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{')) return undefined;
  try {
    return field(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function field(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

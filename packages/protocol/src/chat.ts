// Формы провода чата — нативного интерфейса к Claude Code и Codex поверх панели tmux.
// Одни на агент и веб: живое состояние экрана (`Live`), действие (`Act`), список
// команд (`Commands`) и подробности действия из транскрипта.
//
// Модуль намеренно без зависимостей: веб тянет его подпутём `@termhub/protocol/chat`,
// чтобы в LAN-бандл не уехал libsodium, который тянет корневой index.

import type { RichActivity, RichAsset, RichSource } from './rich.js';

export type AgentId = 'claude' | 'codex' | 'opencode';

/** Что сейчас на экране агента. `unknown` — экран не узнан: кнопок по догадке нет. */
export type ScreenKind = 'idle' | 'working' | 'question' | 'permission' | 'menu' | 'unknown';

export interface ScreenOption {
  /** Клавиша, которой агент принимает этот вариант (цифра, как он её рисует). */
  key: string;
  label: string;
  /** Пояснение варианта, когда агент его рисует. В отпечаток вопроса не входит. */
  hint?: string;
  /** На варианте стоит указатель агента. */
  selected?: boolean;
  /** Отметка в вопросе с несколькими ответами. */
  checked?: boolean;
  /** Вариант «свой ответ»: после его клавиши агент ждёт текст. Его подпись меняется
   *  по мере набора, поэтому в отпечаток вопроса она не входит. */
  free?: boolean;
  /** У свободного варианта: его подпись — уже набранный текст, а не приглашение агента. */
  typed?: boolean;
}

/** Шаг полосы над вопросом (серия вопросов Claude): вопрос серии или шаг отправки. */
export interface ScreenStep {
  /** Название шага, как его рисует агент. */
  label: string;
  /** Вопрос уже отвечен. */
  done?: boolean;
  /** Шаг, который сейчас на экране. */
  current?: boolean;
  /** Последний шаг — отправка ответов, а не вопрос. */
  submit?: boolean;
}

export interface CodexQuestionReply {
  file: string;
  callId: string;
  /** Async question index or the id supplied to request_user_input. */
  target: number | string;
  answer: string[];
}

export interface ScreenQuestion {
  /** Отпечаток заголовка, вариантов и тела — `questionStamp`. */
  stamp: string;
  title: string;
  /** Что агент показал над вопросом: команда, правка, пояснение. */
  body?: string;
  /** Для Bash заголовок описывает действие, body содержит команду, notice — пояснение CLI под ней. */
  permission?: { tool: 'Bash'; notice: string };
  options: ScreenOption[];
  /** Несколько отметок и отдельное подтверждение. */
  multi?: boolean;
  /** Вопрос принимает свой ответ текстом: среди вариантов есть «свой ответ» (он помечен
   *  `free`) либо у вопроса есть поле заметки (Codex). */
  freeText?: boolean;
  /** Поле заметки открыто, и это его текст (пустое поле — пустая строка). Закрытого поля
   *  в ответе нет. */
  notes?: string;
  /** Полоса шагов над вопросом, когда агент её рисует. */
  steps?: ScreenStep[];
  /** Номер текущего шага в `steps`, с единицы. Нет — экран текущий шаг не выделил. */
  step?: number;
  /** Цифра варианта на этом вопросе не отвечает: вариант выбирают указателем (стрелки) и
   *  клавишей отправки. Так устроен вопрос Claude с окном предпросмотра (замер 16.11.2026:
   *  цифра экран не меняет). */
  byPointer?: boolean;
  /** Предпросмотр варианта под указателем — то, что агент рисует рамкой рядом с вариантами
   *  (Claude: текст, который вариант одобряет). В отпечаток не входит: меняется с указателем. */
  preview?: string;
  /** Вопрос без вариантов, только с полем ответа: это текст поля (пустое — пустая строка).
   *  `options` тогда пуст, `freeText` стоит. */
  field?: string;
}

export interface ResumeEntry {
  /** Номер строки в снимке. Действует только вместе с его отпечатком. */
  key: string;
  label: string;
  meta?: string;
  selected?: boolean;
}

export interface ScreenResume {
  stamp: string;
  query: string;
  /** Подвал говорит, что Escape чистит запрос или завершает редактирование. */
  canClear: boolean;
  entries: ResumeEntry[];
  summary?: string;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
}

export const RESUME_QUERY_LIMIT = 256;

export function isResumeQuery(value: unknown): value is string {
  return typeof value === 'string' && value.length <= RESUME_QUERY_LIMIT &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

export type ResumeOperation =
  | { op: 'select'; option: string }
  | { op: 'search'; query: string }
  | { op: 'move'; direction: 'up' | 'down' }
  | { op: 'cancel' };

export type ResumeAction = { kind: 'resume'; stamp: string } & ResumeOperation;

export const NATIVE_COMMANDS = ['model', 'permissions', 'new', 'fork', 'status', 'usage', 'context', 'tasks', 'rewind', 'mcp'] as const;
export type NativeCommand = typeof NATIVE_COMMANDS[number];

export interface NativeEntry {
  key: string;
  label: string;
  hint?: string;
  selected?: boolean;
}

export interface NativeControl {
  id: string;
  label: string;
  dangerous?: boolean;
}

/** Только публичная часть измеренного меню. Клавиши остаются на агенте. */
export interface ScreenNative {
  stamp: string;
  id: string;
  /** Панель /btw и модальное уведомление могут появиться без запуска команды из меню. */
  command: NativeCommand | 'btw' | 'notice';
  title: string;
  body?: string;
  entries: NativeEntry[];
  controls: NativeControl[];
  input?: { label: string; value: string; placeholder?: string };
  canMove?: boolean;
  /** Вывод команды, который не удерживает терминальный диалог. */
  report?: boolean;
}

export type NativeAction = { kind: 'native'; stamp: string } & (
  | { op: 'select'; option: string }
  | { op: 'move'; direction: 'up' | 'down' }
  | { op: 'control'; control: string }
  | { op: 'input'; text: string }
);

export const NATIVE_INPUT_LIMIT = 2048;
export function isNativeInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= NATIVE_INPUT_LIMIT &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

/** Фоновый агент из списка, который рисует сам агент. Заполнено только нарисованное. */
export interface BackgroundAgent {
  /** Тип агента, как он назван в списке («general-purpose»). */
  type?: string;
  /** Описание задачи. */
  task?: string;
  /** Сколько работает, секунды. */
  elapsed?: number;
  tokens?: number;
}

/** Сообщение в очереди агента, как он его рисует. */
export interface QueuedMessage {
  /** Текст по строкам экрана: длинная строка, перенесённая агентом, читается двумя. */
  text: string;
  /** Агент показал не всё сообщение (Codex рисует три строки и многоточие). */
  cut?: boolean;
}

export interface ScreenState {
  kind: ScreenKind;
  /** Строка работы, как её рисует агент. */
  status?: string;
  /** Секунды работы, если агент показывает. */
  elapsed?: number;
  /** Токены из строки работы, если агент их рисует («↓ 2.1k tokens» → 2100). */
  tokens?: number;
  /** Сколько фоновых агентов ждёт агент («Waiting for 2 background agents to finish»). */
  waiting?: number;
  /** Фоновых команд оболочки («1 shell» в подвале). Агент не рисует — поля нет. */
  shells?: number;
  /** Фоновые агенты списком, когда агент рисует сам список. */
  agents?: BackgroundAgent[];
  /** Число фоновых агентов из подвала («← 2 agents») — только когда списка на экране нет. */
  agentCount?: number;
  /** Предупреждения агента, видимые сейчас в переписке на экране (Codex: «⚠ Heads up, you
   *  have less than 25% of your weekly limit left…»): в транскрипт они не пишутся. */
  notices?: string[];
  /** Для `question` и `permission`. */
  question?: ScreenQuestion;
  /** Вопрос ждёт, но на экране его нет: агент говорит о нём и показывает по клавише
   *  (действие `show-question`). Бывает только при `idle` и `working`. */
  pending?: boolean;
  /** id режима из профиля. */
  mode?: string;
  /** Текст в строке ввода агента. */
  input?: string;
  /** Сообщений в очереди агента. */
  queued?: number;
  /** Сами сообщения очереди, от раннего к позднему, — когда агент рисует их тексты. */
  queue?: QueuedMessage[];
  /** SHA-256 точного текста и порядка очереди, связанный с сессией, панелью, агентом
   *  и доступными действиями. При обрезанном/неполном тексте отсутствует. Клиент
   *  возвращает его в unqueue/send-now без пересчёта. */
  queueStamp?: string;
  /** Агент на этом экране называет клавишу возврата из очереди, и строка ввода пуста:
   *  `last` — клавиша вернёт в строку ввода последнее сообщение (Codex), `all` — все разом,
   *  одним текстом (Claude). Нет поля — вернуть сообщение из очереди сейчас нельзя. */
  queueEdit?: 'last' | 'all';
  /** Агент на этом экране называет клавишу «отправить очередь сейчас», и строка ввода
   *  пуста (Claude: «ctrl+x ctrl+s to send now»). Нет поля — так отправить нельзя. */
  queueSend?: boolean;
  /** id известного меню из профиля — для `menu`. */
  menu?: string;
  /** Карточка выбора беседы, если меню /resume распознано. */
  resume?: ScreenResume;
  native?: ScreenNative;
  /** Модель, как её называет экран (Codex пишет её в подвале; Claude — нет). */
  model?: string;
  /** Только для `unknown`: какое правило распознавания не сошлось — короткая английская
   *  фраза для диагностики. Текста с экрана в ней нет. */
  why?: string;
}

/** Независимое наблюдение за жизненным циклом агента. Оно меняет только индикатор:
 *  вопросы, разрешения и все клавиши по-прежнему определяются `screen`. */
export interface AgentActivity {
  kind: 'idle' | 'working' | 'error';
  source: 'codex-transcript' | 'claude-hook' | 'codex-app-server';
  /** Время события и время его первого наблюдения, Unix milliseconds. */
  at: number;
  observedAt: number;
  turn?: string;
  message?: string;
}

export interface LiveState {
  ok: true;
  agent: AgentId;
  version?: string;
  /** Версия агента входит в проверенный диапазон профиля. */
  tested: boolean;
  model?: string;
  screen: ScreenState;
  activity?: AgentActivity;
  modes: { id: string; label: string }[];
  models: { id: string; label: string }[];
  nativeCommands?: NativeCommand[];
}

export type ChatAction =
  | ResumeAction
  | NativeAction
  | { kind: 'command'; command: NativeCommand; key: string }
  /** `over` — отправить поверх текста, который уже набран в строке агента. `key` — ключ
   *  идемпотентности (до 128 знаков): повтор запроса с тем же ключом и текстом в течение
   *  двух минут клавиш не шлёт и получает прежний успешный ответ. Агент, который ключа не
   *  знает, поле отбрасывает. */
  | { kind: 'prompt'; text: string; over?: boolean; key?: string }
  | { kind: 'answer'; stamp: string; option?: string; options?: string[]; text?: string }
  /** Поставить (`on`) или снять одну отметку вопроса с несколькими отметками; вопрос
   *  остаётся на экране, ответ несёт его с новыми отметками.
   *  `text` — свой вариант: вписывается в строку свободного варианта (`option` — её клавиша)
   *  взамен прежнего текста; пустой текст строку очищает. */
  | { kind: 'mark'; stamp: string; option: string; on: boolean; text?: string }
  /** Показать ожидающий вопрос (`ScreenState.pending`): клавиша открытия из профиля. */
  | { kind: 'show-question' }
  /** Перейти к шагу `to` (с единицы) полосы над вопросом `stamp`. */
  | { kind: 'step'; stamp: string; to: number }
  | { kind: 'interrupt' }
  | { kind: 'mode'; to: string }
  | { kind: 'model'; to: string }
  | { kind: 'compact' }
  /** Забрать текст из строки агента: вернуть его и стереть строку. */
  | { kind: 'take-input' }
  /** Вернуть сообщение из очереди агента: клавиша возврата агента (`ScreenState.queueEdit`
   *  говорит, что она вернёт), проверка, что текст встал в строку ввода, затем строка
   *  стирается. Ответ несёт текст в `taken`. `queued` — сколько сообщений в очереди видел
   *  клиент: на экране другое число — отказ `stale`, клавиш нет. `stamp` — отпечаток
   *  наблюдаемой очереди: отсутствует или изменился — тоже `stale` до клавиш. */
  | { kind: 'unqueue'; queued?: number; stamp?: string }
  /** Отправить очередь агента сейчас, не дожидаясь конца хода: клавиша самого агента
   *  (`ScreenState.queueSend`). `stamp` обязателен для исполнения, как у unqueue;
   *  `queued` — дополнительная проверка числа сообщений. */
  | { kind: 'send-now'; queued?: number; stamp?: string }
  /** Сессию смотрят в чате: погасить флаг звонка её окна в tmux (в терминале его гасит само
   *  подключение клиента). Клавиш в панель не шлёт. */
  | { kind: 'seen' };

export interface ChatFailure {
  ok: false;
  reason: string;
  detail: string;
}

export type LiveResult = LiveState | ChatFailure;

/** `steered` — запрос работающему агенту ушёл сразу в идущий ход, мимо очереди. */
export type ActResult = { ok: true; screen: ScreenState; taken?: string; steered?: boolean; historyChanged?: boolean } | ChatFailure;

export interface ChatCommand {
  /** Имя без ведущего «/». */
  name: string;
  hint?: string;
  source: 'builtin' | 'user' | 'project' | 'skill' | 'screen';
  args?: string;
}

export type CommandsResult =
  | { ok: true; commands: ChatCommand[]; verified: boolean }
  | ChatFailure;

export interface ToolDetail {
  assets?: RichAsset[];
  sources?: RichSource[];
  activity?: RichActivity[];
  input?: string;
  output?: string;
  diff?: { path: string; lines: { t: '+' | '-' | ' '; s: string }[] }[];
  pending?: boolean;
  truncated?: boolean;
}

/** Отпечаток вопроса: по нему агент TermHub проверяет, что на экране всё ещё тот
 *  вопрос, на который отвечают. Считается по заголовку, по клавишам с подписями
 *  вариантов и по телу — тому, что агент показал над вопросом (команда, правка):
 *  у запросов разрешения заголовок и варианты типовые, и отличает один запрос от
 *  другого только тело. Любая серия пробельных знаков — пробелы, перенос, отступ — это
 *  один пробел, по краям пробелов нет: тот же вопрос при другой ширине панели переносится
 *  по пробелу иначе, а отпечаток обязан совпасть; пробел внутри строки при этом значим
 *  (`rm -rf / tmp/x` и `rm -rf /tmp/x` — разные запросы). Слово длиннее строки агент рвёт
 *  посередине — такой запрос при другой ширине даёт другой отпечаток, и ответ получит
 *  отказ `stale`. Отметки, указатель и подпись свободного варианта не входят: они
 *  меняются, пока человек отвечает. */
export function questionStamp(
  title: string,
  options: readonly Pick<ScreenOption, 'key' | 'label' | 'free'>[],
  body?: string,
): string {
  const parts = [squeeze(title)];
  for (const option of options) {
    parts.push(option.free ? `${option.key}\u0001` : `${option.key}\u0002${squeeze(option.label)}`);
  }
  const text = `${parts.join('\u0000')}\u0003${squeeze(body ?? '')}`;
  return fnv(text, 0x811c9dc5) + fnv(text, 0x01000193);
}

function squeeze(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** FNV-1a на 32 бита по кодам UTF-16: крипта здесь не нужна — отпечаток сверяет
 *  экран с экраном, а не защищает от подделки. Два прогона с разным зерном дают 64 бита. */
function fnv(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = Math.imul(hash ^ (code & 0xff), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ (code >>> 8), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

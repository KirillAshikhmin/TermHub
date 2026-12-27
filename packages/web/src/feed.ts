import { confirmedOfflineScope } from './offline-scope';
import { offlineStore } from './offline-store';
import { prepareOfflineShell } from './offline';
// Экран ленты сессии — пятая вкладка рабочего пространства. Показывает беседу
// целиком: реплики человека и агента полным текстом, вызовы инструментов — строчкой
// мелким шрифтом, мышление скрыто за тумблером (у Codex оно всегда пустое, поэтому
// прятать его по умолчанию — единственный честный вариант).
//
// Сверху — поиск: сначала по загруженному в память, мгновенно и без сети; не нашлось —
// дочитывает беседу назад страницами, считая просмотренные записи. Находка переносит
// ленту к своему месту (`around`) и подсвечивает запись.
//
// Открывается на хвосте, подтягивает предыдущие при листании вверх и прирастает
// новыми, пока агент работает. Два правила, на которых легко обжечься:
//   • край беседы — `bof`/`eof`, а НЕ пустой список записей: страница бывает пустой
//     на шаге через строку, не влезшую в окно ответа;
//   • страница бывает короче запрошенного лимита, не достигнув края.
// Транспорт (LAN/relay) экрану не виден: он зовёт transport.feed() и читает значение.

import { renderChatMarkdown, linkifyPaths, type PathLinker } from './chat-render';
import type { RichReference } from './rich-markdown';
import type { VisualizationRef } from './visualization-marker';
import { createMark, highlightShell, isShellTool } from './chat-color';
import { mountToolDetail, type ToolDetailHandle } from './chat-tool';
import { importantChatAction, mountChatActionGroups } from './chat-action-groups';
import { openCreateModal } from './dashboard';
import { formatDate } from './format';
import { appendChatTime } from './chat-time';
import { mountChatImageToggle } from './chat-image-display';
import { t } from './i18n';
import { sessionEndNotice } from './session-ended';
import { renderMarkdown } from './markdown';
import { sfeedHash } from './routes';
import { mountSessionBar } from './tabs';
import type { FeedQuestion } from './api';
import { questionQuote, type QuestionMode, type QuestionPick } from './chat-question';
import type { FeedEntry, FeedOptions, FeedPage, FeedResult, Transport } from './transport';
import { errorScreen, iconButton, renderHoloBar, svgIcon, wireToolbar, toast } from './ui';
import { allTokens, formatDuration, formatElapsed, formatTokens, sessionUsage } from './usage';
import { whenCap } from './capabilities';
import { compactPanel } from './chat-panel';

/** Размер страницы: хвост открывается быстро, листание тянет такими же кусками. */
const LIMIT = 100;
/** Период приращения — тот же, что и у опроса сессий. */
const POLL_MS = 3000;
/** Период приращения, пока агент работает (чат знает это с экрана панели). */
const FAST_POLL_MS = 1000;
const RESUME_SYNC_MS = 8000;
/** Насколько близко к верху надо подлистать, чтобы начать тянуть предыдущие. */
const NEAR_TOP = 200;
/** «Внизу» — не дальше двух-трёх строк от конца: палец, остановившийся почти у края,
 *  ещё считается внизу, и приращение к нему прилипает. */
const NEAR_BOTTOM = 100;
/** Сколько держится подсветка записи, к которой перенесли ленту. */
const HIGHLIGHT_MS = 2000;
/** Сколько страниц назад дочитывает один заход поиска, не нашедшего ничего. */
const SEARCH_PAGES = 20;
/** Длина строки вокруг совпадения в находке. */
const SNIPPET = 120;
/** Пауза в наборе, после которой поиск лезет за пределы загруженного: слово
 *  набирают по букве, а дочитывание — дело сетевое. */
const SEARCH_IDLE_MS = 300;
/** Показывать ли мышление (выбор держится между открытиями). */
const THINKING_KEY = 'termhub.feedThinking';
/** Скрыты ли действия: ключ старше тумблера «Показать действия» и хранит прежний смысл —
 *  выбор, сделанный до переворота, не теряется. */
const HIDE_ACTIONS_KEY = 'termhub.feedHideActions';
/** Открыто ли поле поиска по беседе в чате (кнопка шапки переписки). */
const SEARCH_KEY = 'termhub.feedSearch';

/** Экран ленты для роутера и для поиска (таск поиска дописывает свой вид в searchSlot). */
export interface FeedHandle {
  /** Корень экрана (полоса сессий и Holo-бар — его соседи в host). */
  el: HTMLElement;
  /** Полоса поиска над списком: поле, строка о ходе и находки. */
  searchSlot: HTMLElement;
  /** Снимок загруженных записей, от ранней к поздней. */
  entries(): FeedEntry[];
  /** Отпечаток открытой беседы, если его сообщил агент. */
  transcript(): string | undefined;
  /** После выбора агент ещё показывает прежний журнал или не назвал новый. */
  awaitingResumeTranscript(): boolean;
  snapshot(): { entries: FeedEntry[]; window: { bof: boolean; eof: boolean; complete: boolean; skipped: number } };
  /** Дочитать страницу назад. true — страница дочитана и начало ещё впереди,
   *  false — начало беседы достигнуто. null — экрана больше нет: ответа о беседе
   *  не существует, и принимать его за край нельзя. */
  loadOlder(): Promise<boolean | null>;
  /** Перенести ленту к записи по её курсору и подсветить. */
  jumpTo(cursor: string): Promise<void>;
  /** Запросить приращение сейчас, не дожидаясь опроса (чат зовёт на смену состояния агента). */
  refresh(afterResume?: boolean): void;
  /** Отправленное сообщение, которого в транскрипте ещё нет: стоит в конце переписки
   *  с пометкой и исчезает, когда агент запишет реплику с тем же текстом (поле ввода чата). */
  addLocal(text: string, state?: LocalState, at?: number): LocalMessage;
  /** Место в строке шапки переписки под состояние агента с экрана (слово состояния, время,
   *  «Стоп») — его наполняет живая часть чата. В ленте без чата не в разметке. */
  stateSlot: HTMLElement;
  /** Место в конце ряда кнопок шапки — под «Стоп» живой части. */
  stopSlot: HTMLElement;
  /** Состояние агента показано в `stateSlot`: своя подпись «Агент работает» тогда лишняя. */
  setStateShown(on: boolean): void;
  /** Опрос состояния чата ответил, что агента в панели нет: шапка не называет его
   *  работающим (ответ ленты об этом отстаёт), а свою строку отказа «агента нет» под
   *  загруженной перепиской лента не показывает — об этом говорит чат. */
  setAgentGone(on: boolean): void;
  /** Агент сейчас работает: приращение просится раз в секунду, а не раз в три. Условия
   *  опроса те же — вкладка активна, страница видима, очередь запросов пуста. */
  setBusy(on: boolean): void;
  refreshQuestions(): void;
  teardown(): void;
}

/** `sending` — до ответа агента TermHub на отправку; `sent` и `queued` — агент принял
 *  (у работающего — в очередь); `command` — принята слэш-команда: строка «команда
 *  отправлена: /имя», записи транскрипта она не ждёт (агент её может не писать вовсе). */
export type LocalState = 'sending' | 'sent' | 'queued' | 'failed' | 'command';
export interface LocalAction {
  label: string;
  run(): void;
}
export interface LocalMessage {
  /** Сменить пометку. `delivered` — агент принял запрос, ждём записи транскрипта.
   *  После `remove` не делает ничего. */
  set(state: LocalState, opts?: { note?: string; actions?: LocalAction[]; delivered?: boolean }): void;
  remove(): void;
}

/** Находка поиска: запись, к которой переносят ленту, и строка вокруг совпадения. */
export interface FeedHit {
  entry: FeedEntry;
  /** Точка прыжка. Отсутствует у вехи склейки — она не привязана к строке ни
   *  одного из сшитых файлов транскрипта; текст при этом всё равно найден. */
  cursor?: string;
  /** Строка текста с совпадением; длинная — окном вокруг него, края с многоточием. */
  snippet: string;
}

/** Строка вокруг совпадения: сначала своя строка текста, потом окно по её краям. */
function snippetAt(text: string, at: number, len: number): string {
  const from = text.lastIndexOf('\n', at) + 1;
  const end = text.indexOf('\n', at + len);
  const line = text.slice(from, end < 0 ? text.length : end);
  if (line.length <= SNIPPET) return line.trim();
  const start = Math.max(0, at - from - Math.floor((SNIPPET - len) / 2));
  const head = start > 0 ? '…' : '';
  const tail = start + SNIPPET < line.length ? '…' : '';
  return `${head}${line.slice(start, start + SNIPPET).trim()}${tail}`;
}

/** Поиск по загруженным записям: подстрока без учёта регистра, ничего умнее.
 *  Чистая функция над снимком ленты — своего состояния поиск не держит.
 *  Порядок находок — ленты: от ранней к поздней. */
export function searchFeed(entries: FeedEntry[], query: string): FeedHit[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];
  const hits: FeedHit[] = [];
  for (const entry of entries) {
    const at = entry.text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    // Курсор передаём как есть: у вехи склейки его нет (не привязана к строке ни
    // одного из сшитых файлов), но текст найден — и хит показывает его.
    hits.push({ entry, cursor: entry.cursor, snippet: snippetAt(entry.text, at, needle.length) });
  }
  return hits;
}

function readThinking(): boolean {
  try {
    return localStorage.getItem(THINKING_KEY) === '1';
  } catch {
    return false;
  }
}

function writeThinking(on: boolean): void {
  try {
    localStorage.setItem(THINKING_KEY, on ? '1' : '0');
  } catch {
    // Персист необязателен — выбор проживёт хотя бы это открытие.
  }
}

/** Слова на отказ агента. `cursor-stale` сюда не попадает: он лечится сам (см. ask). */
function failureText(res: { reason: string; detail: string }): string {
  if (res.reason === 'no-agent') return t('feed.fail.noAgent');
  if (res.reason === 'no-transcript') return t('feed.fail.noTranscript');
  if (res.reason === 'transcript-pending') return t('chat.pendingHistory');
  if (res.reason === 'unknown-format') return t('feed.fail.unknownFormat');
  if (res.reason === 'forbidden') return t('feed.fail.forbidden');
  const base = t('feed.fail.lookupFailed');
  return res.detail ? `${base}: ${res.detail}` : base;
}

/** Режим «переписка внутри чата»: каркас сессии (полоса сессий, Holo-бар) держит чат,
 *  а лента даёт только список — с оформлением, раскрытием действий и ссылками. */
export interface FeedChatOptions {
  /** На телефоне результаты открываются прямо из шапки ленты. */
  resultsButton?: HTMLButtonElement;
  /** Куда вести пути из текста; `ready` закрывается, когда корни известны. */
  linker: PathLinker & { ready: Promise<void> };
  /** Связь с агентом пропала (`false`) или вернулась (`true`): переписка остаётся на экране. */
  onConnection?: (ok: boolean) => void;
  onSessionEnded?: () => void;
  /** Пустой экран без беседы: узел вместо строки ошибки (приглашение написать запрос,
   *  «агент не запущен»). null — оставить обычный отказ. */
  emptyState?: (reason: 'no-transcript' | 'transcript-pending' | 'no-agent') => HTMLElement | null;
  /** Миниатюры картинок под сообщениями человека и агента (`chat-images.ts`). */
  images?: { attach(box: HTMLElement, text: string): void };
  visualization?: (ref: VisualizationRef) => HTMLElement;
  rich?: { reference(ref: RichReference, at?: number): HTMLElement; attach(entry: FeedEntry, box: HTMLElement): void; register(entries: FeedEntry[]): void };
  onEntries?: (entries: FeedEntry[], complete: boolean) => void;
  /** Агент впервые назвал отпечаток беседы или он изменился. */
  onTranscript?: () => void;
  /** Подтверждённая замена транскрипта после cursor-stale, не обычный прыжок по истории. */
  onReset?: () => void;
  /** Старая локальная отправка больше не относится к выбранной беседе. */
  onConversationChanged?: () => void;
  /** Дополнительные вложения, появившиеся при раскрытии/перепроверке действия. */
  onResult?: (entry: FeedEntry) => void;
  /** Ответить на вопрос из его записи в переписке: вариант неотвеченного вопроса становится
   *  кнопкой. Ждёт ли вопрос ответа на экране агента, решает получатель; `true` — ответ
   *  ушёл агенту. Нет — запись вопроса только читается. */
  questionMode?: (question: FeedQuestion, codex: boolean) => QuestionMode;
  onAnswer?: (entry: FeedEntry, question: FeedQuestion, pick: QuestionPick, mode: QuestionMode) => Promise<'native' | 'message' | false>;
}

/** Монтирует ленту сессии в host. */
export function mountFeed(host: HTMLElement, session: string, transport: Transport, chat?: FeedChatOptions): FeedHandle {
  host.replaceChildren();

  // ── Каркас: полоса сессий + Holo-бар + тело вкладки ──────────────────
  const sbar = chat
    ? null
    : mountSessionBar({
        transport,
        current: session,
        onSwitch: (name) => (location.hash = sfeedHash(name)),
        onCreate: () => openCreateModal(transport),
      });
  let hideBar = (): void => {};
  const toolbar = document.createElement('div');
  toolbar.className = 'th-holowrap th-slide th-slide--top';
  if (!chat) toolbar.append(renderHoloBar({ active: 'feed', session, transport, onHide: () => hideBar() }));

  const main = document.createElement('main');
  main.className = chat ? 'th-feed th-feed--chat' : 'th-feed';

  // ── Шапка: чья беседа, работает ли агент, тумблер мышления ───────────
  const head = document.createElement('div');
  head.className = 'th-feed__head';
  const agentEl = document.createElement('span');
  agentEl.className = 'th-feed__agent';
  const liveEl = document.createElement('span');
  liveEl.className = 'th-feed__live';
  liveEl.setAttribute('role', 'status');
  liveEl.textContent = t('feed.live');
  liveEl.hidden = true;
  const toggleWrap = document.createElement('label');
  toggleWrap.className = 'th-feed__toggle-wrap';
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.className = 'th-feed__toggle';
  toggle.checked = readThinking();
  const toggleText = document.createElement('span');
  toggleText.textContent = t('feed.showThinking');
  toggleWrap.title = t('feed.thinkingHelp');
  toggleWrap.append(toggle, toggleText);
  const actionsWrap = document.createElement('label');
  actionsWrap.className = 'th-feed__toggle-wrap';
  const actionsToggle = document.createElement('input');
  actionsToggle.type = 'checkbox';
  actionsToggle.className = 'th-feed__show-actions';
  actionsToggle.checked = true;
  try { actionsToggle.checked = localStorage.getItem(HIDE_ACTIONS_KEY) !== '1'; } catch { /* необязательная настройка */ }
  actionsWrap.append(actionsToggle, document.createTextNode(t('feed.showActions')));
  // Расход этой сессии: время работы и токены за сегодня, в подсказке — за всю беседу.
  const usageEl = document.createElement('span');
  usageEl.className = 'th-feed__usage';
  usageEl.hidden = true;
  const stateSlot = document.createElement('span');
  stateSlot.className = 'th-feed__state';
  const stopSlot = document.createElement('span');
  stopSlot.className = 'th-feed__stop';
  let stateShown = false;
  let agentGone = false;
  /** Причина отказа, показанного сейчас строкой под перепиской. */
  let noticeReason: string | undefined;
  // В чате поиск, рассуждения и действия — кнопки-иконки. Чекбоксы остаются носителями состояния (их
  // слушают те же обработчики), но в разметку не идут.
  const headButton = (name: 'search' | 'thinking' | 'actions', icon: string, onClick: () => void): HTMLButtonElement => {
    const b = iconButton(icon, t(`feed.toggle.${name}`), onClick);
    b.classList.add('th-feed__tool');
    b.dataset.toggle = name;
    return b;
  };
  const press = (b: HTMLButtonElement, on: boolean): void => {
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('is-on', on);
  };
  const flip = (box: HTMLInputElement): void => {
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change'));
  };
  let searchOn = true;
  if (chat) {
    try { searchOn = localStorage.getItem(SEARCH_KEY) === '1'; } catch { searchOn = false; }
  }
  const searchBtn = headButton('search', 'search', () => setSearch(!searchOn, true));
  const thinkingBtn = headButton('thinking', 'bulb', () => flip(toggle));
  const actionsBtn = headButton('actions', 'bolt', () => flip(actionsToggle));
  const imageToggle = chat ? mountChatImageToggle(main, host.closest<HTMLElement>('.th-chat') ?? host) : null;
  const paintButtons = (): void => {
    press(searchBtn, searchOn);
    press(thinkingBtn, toggle.checked);
    press(actionsBtn, actionsToggle.checked);
  };
  const tools = document.createElement('span');
  if (chat) {
    tools.className = 'th-feed__tools';
    tools.append(searchBtn, thinkingBtn, actionsBtn);
    if (imageToggle) tools.append(imageToggle.button);
    tools.append(stopSlot);
    head.append(agentEl, stateSlot, liveEl, usageEl, tools);
    paintButtons();
  } else head.append(agentEl, liveEl, usageEl, toggleWrap, actionsWrap);

  // Полоса поиска — над списком и под шапкой (наполняется ниже, когда есть чем
  // листать назад: поиску нужны loadOlder и jumpTo).
  const searchSlot = document.createElement('div');
  searchSlot.className = 'th-feed__search';
  searchSlot.hidden = !searchOn;

  // ── Список: край сверху, записи, отказ и счёт пропусков снизу ────────
  const listEl = document.createElement('div');
  listEl.className = 'th-feed__list';
  const edgeEl = document.createElement('div');
  edgeEl.className = 'th-feed__edge';
  edgeEl.hidden = true;
  const itemsEl = document.createElement('div');
  itemsEl.className = 'th-feed__items';
  const noticeEl = document.createElement('div');
  noticeEl.className = 'th-feed__notice';
  noticeEl.setAttribute('role', 'status');
  noticeEl.hidden = true;
  const tailEl = document.createElement('div');
  tailEl.className = 'th-feed__edge th-feed__edge--tail';
  tailEl.hidden = true;
  const skippedEl = document.createElement('div');
  skippedEl.className = 'th-feed__skipped';
  skippedEl.hidden = true;
  // Локальные записи (отправленное, но ещё не записанное агентом) — сразу за перепиской.
  const localEl = document.createElement('div');
  localEl.className = 'th-feed__local-list';
  listEl.append(edgeEl, itemsEl, localEl, tailEl, noticeEl, skippedEl);

  // Кнопка «вниз»: уйдя листать историю, вернуться к концу беседы больше нечем.
  // У конца её нет — там она только закрывала бы последнюю запись.
  const fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'th-fab th-feed__fab';
  fab.setAttribute('aria-label', chat ? t('chat.toLast') : t('feed.toBottom'));
  fab.title = chat ? t('chat.toLast') : t('feed.toBottom');
  fab.append(svgIcon('down'));
  fab.hidden = true;
  main.append(head, searchSlot, listEl, fab);
  if (sbar) {
    host.append(sbar.el, toolbar, main);
    hideBar = wireToolbar({ toolbars: [toolbar], floatMount: main, toggleMount: sbar.toggleSlot }).hide;
  } else host.append(main);

  // ── Состояние окна ленты ─────────────────────────────────────────────
  let items: FeedEntry[] = [];
  const entryNodes = new Map<string, HTMLElement>();
  const questionViews = new Map<FeedQuestion, () => void>();
  const recordedAnswers = new Map<string, string[]>();
  const replyKey = (file: string, call: string, target: string | number) => JSON.stringify([file, call, target]);
  const messageReplies = new WeakSet<FeedQuestion>();
  const refreshQuestions = (): void => { for (const refresh of questionViews.values()) refresh(); };
  let seen = new Set<string>();
  let agent: 'claude' | 'codex' | 'opencode' = 'claude';
  // До первой страницы чья это беседа неизвестно — значка нет, а не «Claude» наугад.
  let agentKnown = false;
  let headCursor = '';
  let transcript: string | undefined;
  let feedRevision = 0;
  let resumeRead: { previous: string | undefined; until: number } | undefined;
  let resumeTranscriptUnconfirmed = false;
  let tailCursor = '';
  let bof = false;
  // Достигнут ли конец беседы загруженным окном: после прыжка к находке — нет.
  let eof = false;
  let complete = true;
  let live = false;
  let skipped = 0;
  let showThinking = toggle.checked;
  let showActions = actionsToggle.checked;
  // Устаревший курсор лечится молча — но ровно один раз на действие.
  let staleRetried = false;
  let disposed = false;
  const endNotice = sessionEndNotice(transport, session, () => {
    clearNotice();
    chat?.onSessionEnded?.();
  });
  let highlightTimer = 0;
  // Последний запрос не дошёл (обрыв связи): в чате опрос продолжается и без `live`,
  // чтобы состояние обновилось само, как только связь вернётся.
  let offline = false;
  let fillingViewport = false;
  let stalledFillCursor: string | undefined;

  const nearBottom = (): boolean => listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight <= NEAR_BOTTOM;
  const paintFab = (): void => {
    fab.hidden = nearBottom();
  };
  let seenHeight = -1;
  let seenScrollHeight = -1;
  let bottomOnShow = false;
  const rememberSize = (): void => {
    // display:none обнуляет геометрию, но не отменяет прежнее положение в беседе.
    if (listEl.clientHeight === 0) return;
    seenHeight = listEl.clientHeight;
    seenScrollHeight = listEl.scrollHeight;
  };
  const toBottom = (): void => {
    bottomOnShow = !!chat && listEl.clientHeight === 0;
    if (bottomOnShow) return;
    listEl.scrollTop = listEl.scrollHeight;
    rememberSize();
    paintFab();
  };
  fab.addEventListener('click', toBottom);

  // Меняется и область переписки (поле ввода, показ вкладки), и сами сообщения
  // (шрифты, изображения, виджеты). Проверяем близость к низу по ПРЕЖНИМ размерам:
  // после догрузки текущий scrollHeight уже оставил бы нас посреди истории.
  const heightWatch =
    chat && typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (disposed || listEl.clientHeight === 0) return;
          const prevHeight = seenHeight;
          const prevScrollHeight = seenScrollHeight;
          rememberSize();
          if (bottomOnShow) toBottom();
          else if (prevHeight >= 0 && (prevHeight !== seenHeight || prevScrollHeight !== seenScrollHeight)
            && prevScrollHeight - listEl.scrollTop - prevHeight <= NEAR_BOTTOM) toBottom();
          paintFab();
          void fillViewport();
        })
      : null;
  heightWatch?.observe(listEl);
  for (const child of listEl.children) heightWatch?.observe(child);

  const showNotice = (text: string, reason?: string): void => {
    noticeEl.hidden = false;
    // В чате у пустой беседы свои слова: приглашение написать запрос и «агент не запущен».
    if (chat?.emptyState && items.length === 0 &&
        (reason === 'no-transcript' || reason === 'transcript-pending' || reason === 'no-agent')) {
      const node = chat.emptyState(reason);
      if (node) {
        noticeEl.replaceChildren(node);
        return;
      }
    }
    // Пустому экрану нужна та же дорога назад, что у Проводника и Репозитория, —
    // сообщение и «Повторить». Но когда беседа уже загружена, сбой одного запроса
    // её не стирает: экран остаётся читаемым, а отказ говорит строкой.
    if (items.length === 0) noticeEl.replaceChildren(errorScreen(text, () => void enqueue(tailJob)));
    else if (chat && agentGone && reason === 'no-agent') {
      // Чат уже сказал «агент не запущен» по опросу состояния — второй строкой не повторяем.
      clearNotice();
      return;
    } else noticeEl.replaceChildren(document.createTextNode(text));
    noticeReason = items.length > 0 ? reason : undefined;
  };
  const clearNotice = (): void => {
    noticeReason = undefined;
    noticeEl.replaceChildren();
    noticeEl.hidden = true;
  };

  // Что написано на верхнем крае списка — взаимоисключающие состояния, поэтому
  // каждый признак назван по своей роли, а не общим «занято».
  let edgeSaysFirstLoad = true;
  let edgeSaysLoadingOlder = false;
  const paintEdge = (): void => {
    // Верхний край: первая страница в пути, тянем предыдущие, начало лежит в другом
    // файле (`complete:false`) или начало беседы достигнуто (`bof`).
    const text = edgeSaysFirstLoad
      ? t('feed.loading')
      : edgeSaysLoadingOlder
        ? t('feed.loadingOlder')
        : !complete
          ? t('feed.incomplete')
          : bof
            ? t('feed.start')
            : '';
    edgeEl.textContent = text;
    edgeEl.hidden = text === '';
    // Нижний край читает `eof`: конца беседы в окне нет — впереди есть что дочитать
    // (так бывает после прыжка к находке, и низ списка тянет продолжение сам).
    const more = agentKnown && !eof;
    tailEl.textContent = more ? t('feed.tailMore') : '';
    tailEl.hidden = !more;
  };

  const paintHeader = (): void => {
    agentEl.textContent = agentKnown ? t(`feed.${agent}`) : '';
    liveEl.hidden = !live || stateShown || agentGone;
    skippedEl.textContent = t('feed.skipped', { n: skipped });
    skippedEl.hidden = skipped === 0;
  };

  // Действия, показанные «выполняется»: результат приходит строкой транскрипта, которая
  // записей не даёт, поэтому после приращения, сдвинувшего хвост, их подробности
  // перечитываются — метка догоняет результат без раскрытия. Только свежие: давнее
  // прерванное действие результата не получит никогда.
  const RUNNING_CHECK = 6;
  const running = new Map<HTMLElement, ToolDetailHandle>();
  const actionGroups = chat ? mountChatActionGroups(itemsEl, paintFab) : null;
  let settling = false;
  const settleRunning = async (): Promise<void> => {
    if (settling || running.size === 0) return;
    settling = true;
    try {
      for (const [row, handle] of [...running].slice(-RUNNING_CHECK)) {
        if (disposed) return;
        if (!row.isConnected) running.delete(row);
        else if (await handle.recheck()) running.delete(row);
      }
    } finally {
      settling = false;
    }
  };

  /** Одна запись. Вид определяется только `kind`: ветки не рисуем — их не бывает. */
  const renderEntry = (entry: FeedEntry, prev: FeedEntry | undefined): HTMLElement => {
    const box = document.createElement('div');
    entryNodes.set(entry.id, box);
    box.className = `th-feed__entry th-feed__entry--${entry.kind}`;
    box.dataset.kind = entry.kind;
    if (entry.cursor) box.dataset.cursor = entry.cursor;
    const rich = !!chat && !!(entry.assets?.length || entry.sources?.length || entry.activity?.length);
    if (rich) box.dataset.rich = 'true';

    if (chat && entry.kind === 'tool' && entry.questions?.length) return renderQuestion(box, entry, chat.linker);

    if (entry.kind === 'tool') {
      // Вопрос агента — не действие: кнопка «действия» его не прячет. Без чата он едет
      // прежней строкой, текст вопроса целиком лежит в самой записи.
      if (entry.questions?.length) box.dataset.kind = 'question';
      else box.hidden = !showActions && !rich;
      // Подряд идущие вызовы читаются одним столбиком — соседа помечаем, чтобы CSS
      // убрал зазор между ними.
      if (prev?.kind === 'tool') box.classList.add('is-cont');
      // Отдельная запись с вложением бывает результатом уже показанного вызова.
      if (chat?.rich && entry.resultEntry && (entry.assets?.length || entry.sources?.length)
        && !entry.tool && !entry.text.trim() && !entry.desc && !entry.detail
        && (!entry.result || entry.result.state === 'done')) {
        chat.rich.attach(entry, box);
        return box;
      }
      // Что агент делает, его словами — первой строкой; «инструмент: аргумент» — второй.
      // Без описания строка прежняя: имя и аргумент лежат прямо в записи.
      let line: HTMLElement = box;
      if (chat && entry.desc) {
        box.classList.add('has-desc');
        const desc = document.createElement('div');
        desc.className = 'th-feed__tooldesc';
        desc.textContent = entry.desc;
        line = document.createElement('span');
        line.className = 'th-feed__toolline';
        box.append(desc, line);
      }
      if (chat && entry.result) line.append(createMark(entry.result));
      if (entry.tool) {
        const name = document.createElement('span');
        name.className = 'th-feed__toolname';
        name.textContent = entry.tool;
        line.append(name);
      }
      const what = document.createElement('span');
      what.className = 'th-feed__tooltext';
      // Агент кладёт имя инструмента и в `tool`, и первым словом `text» — вторую
      // копию не показываем, иначе выходит «Bash Bash cd …».
      const dup = entry.tool && (entry.text === entry.tool || entry.text.startsWith(`${entry.tool} `));
      what.textContent = dup ? entry.text.slice(entry.tool!.length).trimStart() : entry.text;
      line.append(what);
      if (chat) {
        appendChatTime(line, entry.at);
        linkifyPaths(what, chat.linker);
        // Команда оболочки подсвечивается по синтаксису; подсветка заменяет узлы, поэтому
        // ссылки на пути ставятся ещё раз, когда она готова.
        if (isShellTool(entry.tool) && what.textContent) {
          void highlightShell(what, what.textContent).then(() => linkifyPaths(what, chat.linker));
        }
        // Раскрытие — только у действий, у которых агент назвал подробности.
        if (entry.detail && entry.cursor) {
          const cursor = entry.cursor;
          const assetKey = (asset: NonNullable<FeedEntry['assets']>[number]): string => asset.path ? `path:${asset.path}`
            : asset.url ? `url:${asset.url}` : asset.ref ? `asset:${asset.ref.cursor}:${asset.ref.index}` : JSON.stringify(asset);
          const shownAssets = new Set((entry.assets ?? []).map(assetKey));
          const shownSources = new Set((entry.sources ?? []).map((source) => source.id));
          const handle = mountToolDetail(box, entry, () => transport.feedDetail(session, cursor), (detail) => {
            const assets = (detail.assets ?? []).filter((asset) => {
              const key = assetKey(asset);
              if (shownAssets.has(key)) return false;
              shownAssets.add(key);
              return true;
            });
            const sources = (detail.sources ?? []).filter((source) => {
              if (shownSources.has(source.id)) return false;
              shownSources.add(source.id);
              return true;
            });
            // Карточка результата видна и при закрытых подробностях. Повторная
            // проверка pending не заменяет уже открытый просмотр той же карточки.
            if (assets.length || sources.length) {
              const result={...entry,assets,sources,activity:detail.activity};
              chat.rich?.attach(result,box);chat.onResult?.(result);
            }
            if (assets.length || sources.length || detail.activity?.length) box.dataset.rich = 'true';
            actionGroups?.refresh();
          });
          if (entry.result?.state === 'running') running.set(box, handle);
        }
      }
      chat?.rich?.attach(entry, box);
      return box;
    }

    if (entry.kind === 'note' && (entry.note === 'agent-start' || entry.note === 'agent-done' || entry.note === 'agent-message')) {
      renderAgentEvent(box, entry);
      if (chat) appendChatTime(box, entry.at);
      chat?.rich?.attach(entry, box);
      return box;
    }

    if (entry.kind === 'note') {
      chat?.rich?.attach(entry, box);
      const label = document.createElement('span');
      label.className = 'th-feed__notelabel';
      const kept = entry.note === 'compacted' ? entry.retained : undefined;
      label.textContent = kept
        ? t('feed.note.compactedKept', { human: kept.human, agent: kept.agent })
        : entry.note
          ? t(`feed.note.${entry.note}`)
          : '';
      box.append(label);
      if (chat) appendChatTime(box, entry.at);
      // Сохранённое без сжатия раскрывается по тапу (только в чате: в ленте — числа текстом).
      const expandKept = (): void => {
        if (chat && kept && entry.cursor) {
          const cursor = entry.cursor;
          box.classList.add('th-feed__entry--kept');
          mountToolDetail(box, entry, () => transport.feedDetail(session, cursor));
        }
      };
      // Сводка сжатия — не подпись к вехе, а целый markdown-документ: агент дальше
      // работает по нему, а не по беседе. Рисуется карточкой своего цвета, как ответ.
      if (entry.note === 'compacted' && entry.text) {
        box.classList.add('th-feed__entry--summary');
        // В чате — сворачиваемая карточка как у изображений: шапка видна всегда, сводка
        // свёрнута по умолчанию, разворот — щелчком в любом месте шапки. В обычной ленте
        // сводка видна сразу.
        if (chat) {
          box.classList.add('th-summary-card');
          const head = document.createElement('button');
          head.type = 'button';
          head.className = 'th-summary-card__head';
          head.title = t('chat.image.expand');
          head.setAttribute('aria-expanded', 'false');
          head.append(label);
          const time = box.querySelector(':scope > .th-chat-time');
          if (time) head.append(time);
          const body = document.createElement('div');
          body.className = 'th-summary-card__body';
          body.hidden = true;
          const text = document.createElement('div');
          text.className = 'th-feed__text th-feed__md';
          text.append(renderChatMarkdown(entry.text, chat.linker));
          body.append(text);
          if (entry.truncated) {
            const cut = document.createElement('div');
            cut.className = 'th-feed__cut';
            cut.textContent = t('feed.truncated');
            body.append(cut);
          }
          // Сохранённое без сжатия раскрывается изнутри карточки, как у вехи Codex.
          if (kept && entry.cursor) {
            const cursor = entry.cursor;
            const keptRow = document.createElement('div');
            keptRow.className = 'th-summary-card__kept';
            const keptLabel = document.createElement('span');
            keptLabel.className = 'th-summary-card__keptlabel';
            keptLabel.textContent = t('feed.note.compactedKeptShow');
            keptRow.append(keptLabel);
            body.append(keptRow);
            mountToolDetail(keptRow, entry, () => transport.feedDetail(session, cursor));
          }
          box.append(head, body);
          head.addEventListener('click', () => {
            const open = body.hidden;
            body.hidden = !open;
            head.setAttribute('aria-expanded', String(open));
            head.title = t(open ? 'chat.image.collapse' : 'chat.image.expand');
            box.classList.toggle('is-open', open);
          });
          return box;
        }
        const text = document.createElement('div');
        text.className = 'th-feed__text th-feed__md';
        text.append(renderMarkdown(entry.text));
        box.append(text);
        if (entry.truncated) {
          const cut = document.createElement('div');
          cut.className = 'th-feed__cut';
          cut.textContent = t('feed.truncated');
          box.append(cut);
        }
        expandKept();
        return box;
      }
      if (entry.text) {
        const text = document.createElement('div');
        text.className = 'th-feed__notetext';
        text.textContent = entry.text;
        box.append(text);
      }
      expandKept();
      return box;
    }

    const meta = document.createElement('div');
    meta.className = 'th-feed__meta';
    const who = document.createElement('span');
    who.className = 'th-feed__who';
    who.textContent =
      entry.kind === 'human' ? t('feed.you') : entry.kind === 'thinking' ? t('feed.thinking') : t(`feed.${agent}`);
    meta.append(who);
    if (chat) {
      appendChatTime(entry.kind === 'thinking' ? meta : box, entry.at);
    } else if (entry.at) {
      const when = document.createElement('time');
      when.className = 'th-feed__time';
      when.textContent = formatDate(entry.at);
      meta.append(when);
    }
    const text = document.createElement('div');
    text.className = 'th-feed__text';
    // Ответ агента приезжает markdown-ом и в терминале нарисован — в ленте он
    // рисуется тем же набором: заголовки, списки, таблицы, код. Реплику человека
    // рисовать нечем — её набрали руками, и в терминале она тоже как набрана.
    if (entry.kind === 'human') text.textContent = entry.text;
    else {
      text.classList.add('th-feed__md');
      const rich = chat?.rich;
      text.append(chat ? renderChatMarkdown(entry.text, chat.linker, entry.kind === 'agent' ? chat.visualization : undefined,
        rich ? ref => rich.reference(ref, entry.at) : undefined) : renderMarkdown(entry.text));
    }
    if (chat && entry.kind !== 'thinking') box.append(text);
    else box.append(meta, text);
    if (entry.kind !== 'thinking') chat?.images?.attach(box, entry.text);
    chat?.rich?.attach(entry, box);
    if (entry.truncated) {
      const cut = document.createElement('div');
      cut.className = 'th-feed__cut';
      cut.textContent = t('feed.truncated');
      box.append(cut);
    }
    if (entry.kind === 'thinking') box.hidden = !showThinking;
    return box;
  };

  /** Вопрос, который агент задал: значок, текст с оформлением, варианты с пояснениями и
   *  данный ответ — выбранный вариант выделен, свой текст стоит строкой «ответ: …». У
   *  одиночного вопроса без ответа варианты — кнопки (`chat.onAnswer`): ответ уходит в
   *  агент, если вопрос на его экране ещё ждёт. */
  const renderQuestion = (box: HTMLElement, entry: FeedEntry, linker: PathLinker): HTMLElement => {
    box.className = 'th-feed__entry th-feed__entry--question';
    box.dataset.kind = 'question';
    for (const q of entry.questions ?? []) {
      const item = document.createElement('div');
      item.className = 'th-q';
      const mark = document.createElement('span');
      mark.className = 'th-q__mark';
      mark.setAttribute('aria-label', t('feed.question.label'));
      mark.textContent = '?';
      const body = document.createElement('div');
      body.className = 'th-q__body';
      appendChatTime(body, entry.at);
      if (q.header) {
        const header = document.createElement('div');
        header.className = 'th-q__header';
        header.textContent = q.header;
        body.append(header);
      }
      const text = document.createElement('div');
      text.className = 'th-q__text th-feed__md';
      text.append(renderChatMarkdown(q.text, linker));
      body.append(text);
      const codex = entry.tool === 'request_user_input_async' || entry.tool === 'request_user_input';
      const selectable = chat?.onAnswer && !q.multi && (codex || entry.questions!.length === 1);
      const status = document.createElement('div');
      status.className = 'th-q__status';
      status.setAttribute('role', 'status');
      body.append(status);
      let mode: QuestionMode = 'unavailable';
      let busy = false;
      const submit = async (choice: QuestionPick): Promise<void> => {
        if (busy || q.answer !== undefined || mode === 'unavailable' || !questionViews.has(q)) return;
        busy = true;
        sync();
        try {
          const sent = await chat?.onAnswer?.(entry, q, choice, mode);
          if (sent && q.answer === undefined) {
            q.answer = ['label' in choice ? choice.label : choice.text];
            if (sent === 'message') messageReplies.add(q);
          }
        } finally { busy = false; sync(); }
      };
      const options = new Map<HTMLElement, string>();
      if (q.options?.length) {
        const list = document.createElement('ul');
        list.className = 'th-q__options';
        for (const o of q.options) {
          const li = document.createElement('li');
          li.className = 'th-q__option';
          const label = document.createElement('span');
          label.className = 'th-q__label';
          label.textContent = o.label;
          li.append(label);
          if (o.hint) {
            const hint = document.createElement('span');
            hint.className = 'th-q__hint';
            hint.textContent = o.hint;
            li.append(hint);
          }
          if (selectable) {
            li.addEventListener('click', () => void submit({ label: o.label }));
            li.addEventListener('keydown', ev => {
              if (ev.key !== 'Enter' && ev.key !== ' ') return;
              ev.preventDefault();
              void submit({ label: o.label });
            });
          }
          options.set(li, o.label);
          list.append(li);
        }
        body.append(list);
      }
      const row = document.createElement('form');
      const input = document.createElement('input');
      const send = document.createElement('button');
      if (selectable && (codex || !options.size) && !q.answer) {
        row.className = 'th-q__own';
        input.type = 'text';
        input.className = 'th-q__input';
        input.placeholder = t('feed.question.own');
        input.setAttribute('aria-label', input.placeholder);
        send.type = 'submit';
        send.className = 'th-q__send';
        send.textContent = t('feed.question.send');
        row.addEventListener('submit', ev => {
          ev.preventDefault();
          if (input.value.trim()) void submit({ text: input.value.trim() });
        });
        row.append(input, send);
        body.append(row);
      }
      let previousMode: QuestionMode | undefined;
      let previousBusy: boolean | undefined;
      const sync = (): void => {
        mode = selectable ? chat?.questionMode?.(q, codex) ?? 'native' : 'unavailable';
        if (!q.answer && previousMode === mode && previousBusy === busy) return;
        previousMode = mode;
        previousBusy = busy;
        const enabled = selectable && !q.answer && !busy && mode !== 'unavailable';
        const key = messageReplies.has(q) ? 'sentMessage' : codex && selectable && !q.answer ? mode : undefined;
        const caption = key ? t(`chat.question.${key}`) : '';
        if (status.textContent !== caption) status.textContent = caption;
        status.hidden = !caption;
        for (const [li, label] of options) {
          const chosen = q.answer?.includes(label) ?? false;
          li.classList.toggle('is-chosen', chosen);
          li.classList.toggle('is-pickable', Boolean(enabled));
          if (enabled) { li.setAttribute('role', 'button'); li.tabIndex = 0; }
          else { li.removeAttribute('role'); li.removeAttribute('tabindex'); }
          if (chosen) li.setAttribute('aria-label', t('feed.question.chosen', { text: label }));
        }
        input.disabled = send.disabled = !enabled;
        if (q.answer) {
          row.remove();
          if (!body.querySelector('.th-q__answer')) {
            const labels = new Set(options.values());
            for (const own of q.answer.filter(a => !labels.has(a))) {
              const line = document.createElement('div');
              line.className = 'th-q__answer';
              line.textContent = t('feed.question.answer', { text: own });
              body.append(line);
            }
          }
          questionViews.delete(q);
        }
      };
      if (selectable && !q.answer) questionViews.set(q, sync);
      sync();
      item.append(mark, body);
      box.append(item);
    }
    if (entry.truncated) {
      const cut = document.createElement('div');
      cut.className = 'th-feed__cut';
      cut.textContent = t('feed.truncated');
      box.append(cut);
    }
    return box;
  };

  /** Событие фонового агента: запуск, завершение (с длительностью, если агент её дал) или
   *  пришедшее от него сообщение — оно свёрнуто в строку и раскрывается по нажатию. */
  const renderAgentEvent = (box: HTMLElement, entry: FeedEntry): HTMLElement => {
    box.classList.add('th-feed__entry--event');
    box.dataset.note = entry.note;
    if (!chat && entry.at) box.title = formatDate(entry.at);
    if (entry.note === 'agent-message') {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'th-feed__notelabel th-feed__event-toggle';
      toggleBtn.textContent = entry.from ? t('feed.note.agent-message', { from: entry.from }) : t('feed.note.agent-message-anon');
      toggleBtn.setAttribute('aria-expanded', 'false');
      const body = document.createElement('div');
      body.className = 'th-feed__event-body th-feed__text th-feed__md';
      body.hidden = true;
      let filled = false;
      toggleBtn.addEventListener('click', () => {
        if (!filled) {
          filled = true;
          body.append(chat ? renderChatMarkdown(entry.text, chat.linker) : renderMarkdown(entry.text));
          if (entry.truncated) {
            const cut = document.createElement('div');
            cut.className = 'th-feed__cut';
            cut.textContent = t('feed.truncated');
            body.append(cut);
          }
        }
        body.hidden = !body.hidden;
        toggleBtn.setAttribute('aria-expanded', String(!body.hidden));
      });
      box.append(toggleBtn, body);
      return box;
    }
    const label = document.createElement('span');
    label.className = 'th-feed__notelabel';
    const key =
      entry.note === 'agent-start' ? 'agent-start'
      : entry.outcome === 'failed' ? 'agent-failed'
      : entry.outcome === 'stopped' ? 'agent-stopped'
      : 'agent-done';
    const words = t(`feed.note.${key}`, { name: entry.text });
    label.textContent = entry.elapsed !== undefined ? `${words} · ${formatElapsed(entry.elapsed)}` : words;
    box.append(label);
    return box;
  };

  const applyThinking = (): void => {
    for (const el of itemsEl.querySelectorAll<HTMLElement>('[data-kind="thinking"]')) el.hidden = !showThinking;
  };

  actionsToggle.addEventListener('change', () => {
    showActions = actionsToggle.checked;
    try { localStorage.setItem(HIDE_ACTIONS_KEY, showActions ? '0' : '1'); } catch { /* необязательная настройка */ }
    if (actionGroups) actionGroups.setVisible(showActions);
    else for (const el of itemsEl.querySelectorAll<HTMLElement>('[data-kind="tool"]')) el.hidden = !showActions && el.dataset.rich !== 'true';
    paintButtons();
    paintHits(lastHits);
    void fillViewport();
  });

  toggle.addEventListener('change', () => {
    showThinking = toggle.checked;
    writeThinking(showThinking);
    applyThinking();
    paintButtons();
    // Находки на мышление зависят от того же тумблера: включили — открылись
    // обратно, выключили — перестали притворяться доступными (см. jumpable).
    paintHits(lastHits);
    void fillViewport();
  });

  // Окно заменили целиком (прыжок к находке, хвост заново): снимок поиска сделан
  // по прежнему окну и правдой быть перестал. Поиск подписывается ниже — ему
  // нужны loadOlder и jumpTo, которых здесь ещё нет.
  let windowReplaced = (): void => {};

  const resetWindow = (): void => {
    stalledFillCursor = undefined;
    items = [];
    entryNodes.clear();
    questionViews.clear();
    recordedAnswers.clear();
    actionGroups?.reset();
    seen = new Set<string>();
    itemsEl.replaceChildren();
    running.clear();
    bof = false;
    eof = false;
    complete = true;
    skipped = 0;
  };

  // ── Локальные записи: отправлено, но транскрипта ещё нет ─────────────
  interface LocalRec {
    key: string;
    state: LocalState;
    delivered: boolean;
    el: HTMLElement;
  }
  const locals: LocalRec[] = [];
  const sameText = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const dropLocal = (rec: LocalRec): void => {
    const i = locals.indexOf(rec);
    if (i >= 0) locals.splice(i, 1);
    rec.el.remove();
  };
  const conversationChanged = (): void => {
    for (const rec of [...locals]) dropLocal(rec);
    chat?.onConversationChanged?.();
  };
  /** Пришла реплика человека: снимаем локальную запись с тем же текстом. Агент мог
   *  записать реплику иначе (вложение стало «[Image #1]») — тогда уходит старейшая из
   *  принятых агентом: транскрипт пишется в порядке отправки. Ошибочную снимает только
   *  точное совпадение: пользователь мог отправить оставленный ввод через терминал. */
  const settleLocal = (text: string): void => {
    const key = sameText(text);
    const exact = locals.find((l) => l.key === key);
    // Строку команды снимает только её собственная запись: команда-меню в транскрипт не
    // пишется, и по порядку отправки её снимать нельзя — ушло бы чужое сообщение.
    const rec = exact ?? locals.find((l) => l.state !== 'failed' && l.state !== 'command' && l.delivered);
    if (rec) dropLocal(rec);
  };
  const addLocal = (text: string, state: LocalState = 'sending', at?: number): LocalMessage => {
    const box = document.createElement('div');
    box.className = 'th-feed__entry th-feed__entry--human th-feed__entry--local';
    const body = document.createElement('div');
    body.className = 'th-feed__text';
    body.textContent = text;
    const status = document.createElement('div');
    status.className = 'th-feed__local';
    status.setAttribute('role', 'status');
    if (chat) appendChatTime(box, at);
    box.append(body, status);
    const rec: LocalRec = { key: sameText(text), state, delivered: false, el: box };
    const paint = (note?: string, actions: LocalAction[] = []): void => {
      box.dataset.state = rec.state;
      const command = rec.state === 'command';
      box.classList.toggle('is-command', command);
      // Строка команды — без плашки сообщения: имя команды стоит в самой пометке.
      if (command) body.remove();
      else if (body.parentNode !== box) box.insertBefore(body, status);
      const label = document.createElement('span');
      label.className = 'th-feed__local-state';
      label.textContent = command
        ? t('chat.local.command', { name: text.trim().split(/\s/)[0] ?? '' })
        : t(`chat.local.${rec.state}`);
      status.replaceChildren(label);
      if (note) {
        const n = document.createElement('span');
        n.className = 'th-feed__local-note';
        n.textContent = note;
        status.append(n);
      }
      for (const action of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'th-feed__local-btn';
        b.textContent = action.label;
        b.addEventListener('click', () => {
          if (locals.includes(rec) && b.parentElement === status) action.run();
        });
        status.append(b);
      }
    };
    paint();
    chat?.images?.attach(box, text);
    locals.push(rec);
    const stick = nearBottom();
    localEl.append(box);
    if (stick || locals.length === 1) toBottom();
    return {
      set: (next, opts = {}) => {
        if (!locals.includes(rec)) return;
        rec.state = next;
        if (opts.delivered !== undefined) rec.delivered = opts.delivered;
        // Та же команда ещё раз — одна строка, а не столбик одинаковых.
        if (next === 'command') for (const twin of locals.filter((l) => l !== rec && l.state === 'command' && l.key === rec.key)) dropLocal(twin);
        paint(opts.note, opts.actions);
      },
      remove: () => dropLocal(rec),
    };
  };

  /** Вклеивает страницу в окно и возвращает, сколько записей действительно прибавилось
   *  (склейка беседы приезжает одной и той же записью в обеих соседних страницах). */
  const applyPage = (pageData: FeedPage, where: 'prepend' | 'append'): number => {
    if (pageData.transcript !== undefined && pageData.transcript !== transcript) {
      transcript = pageData.transcript;
      resumeTranscriptUnconfirmed = false;
      chat?.onTranscript?.();
    }
    agent = pageData.agent;
    agentKnown = true;
    live = pageData.live;
    complete = pageData.complete;
    skipped += pageData.skipped;
    if (where === 'prepend') {
      headCursor = pageData.head;
      bof = pageData.bof;
    } else {
      tailCursor = pageData.tail;
      eof = pageData.eof;
      if (items.length === 0) {
        headCursor = pageData.head;
        bof = pageData.bof;
      }
    }
    for (const reply of pageData.questionReplies ?? []) {
      recordedAnswers.set(replyKey(reply.file, reply.callId, reply.target), reply.answer);
    }
    const fresh = pageData.entries.filter((e) => !seen.has(e.id));
    if (chat && (pageData.questionReplies?.length || fresh.some(e => e.questions || e.kind === 'human' && e.text.startsWith('> ')))) {
      const timeline = where === 'prepend' ? [...fresh, ...items] : [...items, ...fresh];
      const byQuote = new Map<string, FeedQuestion | null>();
      for (const entry of timeline) {
        if (entry.tool === 'request_user_input_async' || entry.tool === 'request_user_input') {
          for (const [index, q] of (entry.questions ?? []).entries()) {
            const file = entry.cursor?.split(':', 1)[0];
            const target = entry.tool === 'request_user_input' ? q.id : index;
            if (file && entry.callId && target !== undefined) {
              const recorded = recordedAnswers.get(replyKey(file, entry.callId, target));
              if (recorded && !q.answer) { q.answer = recorded; questionViews.get(q)?.(); }
            }
            const quote = questionQuote(q.text);
            // Repeated identical prompts have no unique quoted-message identity.
            byQuote.set(quote, byQuote.has(quote) ? null : q);
          }
        } else if (entry.kind === 'human' && entry.text.startsWith('> ')) {
          const end = entry.text.indexOf('\n\n');
          if (end < 0 || entry.truncated) continue;
          const q = byQuote.get(entry.text.slice(0, end + 2));
          const reply = entry.text.slice(end + 2).trim();
          if (q && !q.answer && reply) {
            q.answer = [reply];
            messageReplies.add(q);
            questionViews.get(q)?.();
          }
        }
      }
    }
    chat?.rich?.register(where === 'prepend' ? [...fresh, ...items] : [...items, ...fresh]);
    for (const e of fresh) seen.add(e.id);
    if (where === 'append') for (const e of fresh) if (e.kind === 'human') settleLocal(e.text);
    if (fresh.length > 0) {
      const frag = document.createDocumentFragment();
      if (where === 'prepend') {
        for (let i = 0; i < fresh.length; i += 1) frag.append(renderEntry(fresh[i]!, fresh[i - 1]));
        const wasHeight = listEl.scrollHeight;
        const wasTop = listEl.scrollTop;
        itemsEl.prepend(frag);
        items = [...fresh, ...items];
        actionGroups?.update(items, entryNodes, showActions);
        // Листающий историю не должен дёргаться: держим под пальцем ту же запись.
        listEl.scrollTop = wasTop + (listEl.scrollHeight - wasHeight);
        rememberSize();
      } else {
        // «Внизу ли» решается здесь, в момент вклейки, а не перед запросом: за время
        // ответа пользователь мог уйти листать историю — или, наоборот, дойти до низа.
        const stick = nearBottom();
        let prev = items[items.length - 1];
        for (const e of fresh) {
          frag.append(renderEntry(e, prev));
          prev = e;
        }
        itemsEl.append(frag);
        items = [...items, ...fresh];
        actionGroups?.update(items, entryNodes, showActions);
        if (stick) toBottom();
      }
    }
    paintHeader();
    paintEdge();
    paintFab();
    chat?.onEntries?.(items, bof && eof && complete && skipped === 0);
    return fresh.length;
  };

  /** Один запрос к агенту. `null` — отказ уже показан (или ответ устарел),
   *  `'stale'` — курсор протух и хвост стоит взять заново. */
  let answered = false;
  const ask = async (opts: FeedOptions): Promise<FeedPage | 'stale' | null> => {
    if (disposed || endNotice.ended) return null;
    const revision = feedRevision;
    let res: FeedResult;
    try {
      res = await transport.feed(session, { limit: LIMIT, ...opts });
    } catch {
      if (!disposed && !endNotice.ended && revision === feedRevision) {
        offline = true;
        chat?.onConnection?.(false);
        showNotice(t('feed.loadError'));
      }
      return null;
    }
    if (disposed || endNotice.ended || revision !== feedRevision) return null;
    if (!res.ok && res.reason === 'session-ended') {
      endNotice.show();
      return null;
    }
    // Первый ответ тоже называется: шапке чата нужен статус «подключено», а не только
    // возврат после обрыва.
    if (res.ok && (offline || !noticeEl.hidden)) stalledFillCursor = undefined;
    if (offline || !answered) {
      offline = false;
      answered = true;
      chat?.onConnection?.(true);
    }
    if (res.ok) {
      staleRetried = false;
      clearNotice();
      return res;
    }
    if (res.reason === 'cursor-stale') {
      const byCursor = Boolean(opts.before ?? opts.after ?? opts.around);
      // Хвост курсора не называл, либо лечение уже пробовали: дело не в устаревшем
      // курсоре — показываем как сбой поиска.
      if (byCursor && !staleRetried) return 'stale';
      showNotice(failureText({ reason: 'lookup-failed', detail: res.detail }));
      return null;
    }
    showNotice(failureText(res), res.reason);
    return null;
  };

  // Очередь запросов: один в полёте, порядок — как просили. Флага занятости мало:
  // отброшенная просьба листать вверх не повторится сама (пользователь уже у края,
  // и второго события прокрутки не будет), поэтому она не отбрасывается, а ждёт.
  let chain: Promise<void> = Promise.resolve();
  let queueDepth = 0;
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    queueDepth += 1;
    const run = chain.then(job, job).finally(() => {
      queueDepth -= 1;
    });
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const transcriptChanged = (page: FeedPage): boolean =>
    transcript !== undefined && page.transcript !== undefined && page.transcript !== transcript;

  /** Взять хвост беседы заново — с нуля, окном по умолчанию. Внутри очереди его
   *  зовут напрямую: через enqueue он ждал бы сам себя. */
  const tailJob = async (replaced = false, resume?: NonNullable<typeof resumeRead>): Promise<void> => {
    try {
      const pageData = await ask({});
      if (resume) {
        if (resume !== resumeRead) return;
        const resolved = pageData && pageData !== 'stale' && (resume.previous === undefined || transcriptChanged(pageData));
        if (!resolved && Date.now() < resume.until) return;
        // Обычный опрос обнаружит новый отпечаток и после завершения ожидания.
        resumeRead = undefined;
      }
      if (!pageData || pageData === 'stale') return;
      const switched = transcriptChanged(pageData);
      resetWindow();
      // Пока ждём отпечаток после /resume, пользователь может начать новую отправку.
      if (switched || (replaced && !resume)) conversationChanged();
      if (replaced || switched) chat?.onReset?.();
      applyPage(pageData, 'append');
      toBottom();
      windowReplaced();
    } finally {
      edgeSaysFirstLoad = false;
      paintEdge();
      void fillViewport();
    }
  };

  const olderJob = async (): Promise<boolean | null> => {
    if (disposed) return null;
    if (bof) return false;
    edgeSaysLoadingOlder = true;
    paintEdge();
    try {
      for (;;) {
        const pageData = await ask({ before: headCursor });
        if (disposed) return null;
        if (pageData === 'stale' || (pageData && transcriptChanged(pageData))) {
          staleRetried = true;
          await tailJob(true, resumeRead);
          return !bof;
        }
        if (!pageData) return !bof;
        // Пустая страница со сдвинутым курсором — шаг через строку, не влезшую в
        // окно ответа: край НЕ достигнут, идём дальше. Остановка — только по `bof`
        // или по курсору, который перестал двигаться.
        const moved = pageData.head !== headCursor;
        if (applyPage(pageData, 'prepend') > 0 || bof || !moved) return !bof;
      }
    } finally {
      edgeSaysLoadingOlder = false;
      paintEdge();
    }
  };

  const newerJob = async (): Promise<void> => {
    if (disposed) return;
    if (resumeRead) return tailJob(true, resumeRead);
    const pageData = await ask({ after: tailCursor });
    if (disposed) return;
    if (pageData === 'stale' || (pageData && transcriptChanged(pageData))) {
      staleRetried = true;
      await tailJob(true, resumeRead);
      return;
    }
    if (!pageData) return;
    const moved = pageData.tail !== tailCursor;
    applyPage(pageData, 'append');
    void fillViewport();
    if (moved) void settleRunning();
  };

  const highlight = (cursor: string): void => {
    // Курсор агент даёт всей строке транскрипта, а не записи: с одним курсором в
    // списке стоит целая группа (у Claude строка часто начинается мышлением, за
    // которым идёт реплика). Находка принадлежит этой строке — отмечаем её всю.
    const group = [...itemsEl.querySelectorAll<HTMLElement>('[data-cursor]')].filter(
      (el) => el.dataset.cursor === cursor,
    );
    if (group.length === 0) return;
    for (const el of group) actionGroups?.reveal(el);
    // Вести надо к ВИДИМОЙ записи строки: отметка на скрытом мышлении прокруткой не
    // показывается, и переход доехал бы до человека без единого следа.
    let target = group.find((el) => !el.hidden);
    if (!target) {
      // Вся строка спрятана тумблером, а след перехода нужен: показываем ту самую
      // запись, ради которой прыгали. Выбор тумблера при этом не меняем — его
      // вернёт себе первое же переключение (applyThinking).
      target = group[0]!;
      target.hidden = false;
    }
    for (const el of group) el.classList.add('is-hit');
    bottomOnShow = false;
    target.scrollIntoView?.({ block: 'center' });
    rememberSize();
    window.clearTimeout(highlightTimer);
    highlightTimer = window.setTimeout(() => {
      for (const el of group) el.classList.remove('is-hit');
    }, HIGHLIGHT_MS);
  };

  const jumpJob = async (cursor: string): Promise<void> => {
    const pageData = await ask({ around: cursor });
    if (disposed) return;
    if (pageData === 'stale' || (pageData && transcriptChanged(pageData))) {
      staleRetried = true;
      await tailJob(true, resumeRead);
      return;
    }
    if (!pageData) return;
    resetWindow();
    applyPage(pageData, 'append');
    highlight(cursor);
    windowReplaced();
  };

  // По одной подкачке в каждую сторону за раз: событий прокрутки приходит куда
  // больше, чем страниц, и вторая просьба только заняла бы очередь.
  //
  // Но «занят» — не ответ: он неотличим от «дальше есть ещё», и вызывающий (поиск
  // дочитывает ленту назад) счёл бы непрочитанную страницу прочитанной. Поэтому
  // вторая просьба не отбивается, а ждёт ту же подкачку и получает её настоящий
  // итог. Значений о беседе два — «дочитал, начало впереди» и «начало достигнуто»;
  // снесённый экран не отвечает о беседе вовсе и говорит null.
  let olderRun: Promise<boolean | null> | null = null;
  const loadOlder = (): Promise<boolean | null> => {
    if (disposed) return Promise.resolve(null);
    if (bof) return Promise.resolve(false);
    if (olderRun) return olderRun;
    const run = enqueue(olderJob).finally(() => {
      if (olderRun === run) olderRun = null;
    });
    olderRun = run;
    return run;
  };

  // Скрытые действия и размышления занимают место на странице API, но не в окне чата.
  async function fillViewport(): Promise<void> {
    if (!chat || fillingViewport) return;
    fillingViewport = true;
    try {
      while (!disposed && !endNotice.ended && !offline && !resumeRead && !bof &&
        headCursor && headCursor !== stalledFillCursor && shown() &&
        listEl.clientHeight > 0 && listEl.scrollHeight <= listEl.clientHeight) {
        const before = headCursor;
        if (!await loadOlder()) break;
        if (headCursor === before) {
          stalledFillCursor = before;
          break;
        }
      }
    } finally { fillingViewport = false; }
  }

  let newerInQueue = false;
  const loadNewer = async (): Promise<void> => {
    if (disposed || newerInQueue) return;
    newerInQueue = true;
    try {
      await enqueue(newerJob);
    } finally {
      newerInQueue = false;
    }
  };
  const refresh = (afterResume = false): void => {
    if (disposed) return;
    if (!afterResume) {
      void loadNewer();
      return;
    }
    feedRevision += 1;
    const read = resumeRead = { previous: transcript, until: Date.now() + RESUME_SYNC_MS };
    conversationChanged();
    resumeTranscriptUnconfirmed = true;
    // После выбора ждём текущую беседу запросом без курсора, даже если старый запрос в полёте.
    void enqueue(async () => {
      if (resumeRead === read) await tailJob(true, read);
    });
  };

  const jumpTo = (cursor: string): Promise<void> => enqueue(() => jumpJob(cursor));

  // ── Поиск: мгновенно по загруженному, дальше — дочитыванием назад ─────
  const queryEl = document.createElement('input');
  queryEl.type = 'search';
  queryEl.className = 'th-input th-feed__query';
  queryEl.placeholder = t('feed.search.placeholder');
  queryEl.setAttribute('aria-label', t('feed.search.placeholder'));
  const statusEl = document.createElement('div');
  statusEl.className = 'th-feed__searchstatus';
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;
  const moreEl = document.createElement('button');
  moreEl.type = 'button';
  moreEl.className = 'th-btn th-btn--sm th-feed__searchmore';
  moreEl.textContent = t('feed.search.deeper');
  moreEl.hidden = true;
  const hitsEl = document.createElement('div');
  hitsEl.className = 'th-feed__hits';
  searchSlot.append(queryEl, statusEl, moreEl, hitsEl);

  // Поколение поиска: следующий запрос обесценивает идущее дочитывание, и его
  // поздние страницы уже не считаются просмотренными для нового слова.
  let searchGen = 0;
  let searchTimer = 0;

  const paintStatus = (text: string, deeper: boolean): void => {
    statusEl.textContent = text;
    statusEl.hidden = text === '';
    moreEl.hidden = !deeper;
  };

  // Находки, показанные последними, — чтобы при переключении тумблера
  // перерисовать их доступность заново, не гоняя поиск (тот же снимок, другой вид).
  let lastHits: FeedHit[] = [];

  /** Находку можно открыть, только если у неё есть точка прыжка и её запись не
   *  спрятана тумблером мышления — иначе клик либо не имеет цели вовсе (веха
   *  склейки без курсора), либо вёл бы к записи, которой сейчас не видно в ленте. */
  const jumpable = (hit: FeedHit): boolean => Boolean(hit.cursor) && (hit.entry.kind !== 'thinking' || showThinking)
    && (hit.entry.kind !== 'tool' || showActions || Boolean(hit.entry.questions?.length)
      || Boolean(chat && importantChatAction(hit.entry, entryNodes.get(hit.entry.id))));

  const paintHits = (found: FeedHit[]): void => {
    lastHits = found;
    const frag = document.createDocumentFragment();
    for (const hit of found) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'th-feed__hit';
      const canJump = jumpable(hit);
      row.disabled = !canJump;
      if (hit.cursor) row.dataset.cursor = hit.cursor;
      if (!chat && hit.entry.at) {
        const when = document.createElement('time');
        when.className = 'th-feed__hittime';
        when.textContent = formatDate(hit.entry.at);
        row.append(when);
      }
      const kind = document.createElement('span');
      kind.className = 'th-feed__hitkind';
      kind.textContent = t(`feed.kind.${hit.entry.kind}`);
      const text = document.createElement('span');
      text.className = 'th-feed__hittext';
      text.textContent = hit.snippet;
      row.append(kind, text);
      if (chat) appendChatTime(row, hit.entry.at);
      if (canJump) {
        const cursor = hit.cursor!;
        row.addEventListener('click', () => void jumpTo(cursor));
      }
      frag.append(row);
    }
    hitsEl.replaceChildren(frag);
  };

  /** Дочитывает назад страницами, пока не найдёт, не упрётся в начало беседы
   *  или не истратит свои SEARCH_PAGES страниц. */
  const deepen = async (my: number, query: string): Promise<void> => {
    paintStatus(t('feed.search.scanning', { n: items.length }), false);
    for (let page = 0; page < SEARCH_PAGES; page += 1) {
      const had = items.length;
      const more = await loadOlder();
      if (disposed || my !== searchGen) return;
      const found = searchFeed(items, query);
      if (found.length > 0) {
        paintHits(found);
        paintStatus(t('feed.search.found', { n: found.length }), false);
        return;
      }
      // Начало беседы достигнуто — искать больше негде, кнопки «дальше» нет.
      if (!more) {
        paintStatus(t('feed.search.all'), false);
        return;
      }
      // Страница не прибавилась, хотя край не достигнут: подкачку сейчас ведёт
      // листание или она сорвалась. Бюджет на это не тратим — пусть человек
      // попросит ещё сам.
      if (items.length === had) break;
      paintStatus(t('feed.search.scanning', { n: items.length }), false);
    }
    paintStatus(t('feed.search.limit', { n: items.length }), true);
  };

  /** Начинает заход дочитывания, если он ещё чей-то. Своей очереди поверх очереди
   *  экрана не держим: вторая просьба к loadOlder() ждёт ту же подкачку и получает
   *  её настоящий итог, так что заход поверх идущего страницу не теряет. */
  const startScan = (my: number, query: string): void => {
    if (disposed || my !== searchGen) return;
    void deepen(my, query);
  };

  const runSearch = (query: string): void => {
    searchGen += 1;
    const my = searchGen;
    window.clearTimeout(searchTimer);
    if (query.trim() === '') {
      paintHits([]);
      paintStatus('', false);
      return;
    }
    const found = searchFeed(items, query);
    paintHits(found);
    if (found.length > 0) {
      paintStatus(t('feed.search.found', { n: found.length }), false);
      return;
    }
    // По загруженному пусто — дочитываем назад, честно показывая счёт. Не сразу:
    // на следующей букве этот заход всё равно стал бы ничьим.
    searchTimer = window.setTimeout(() => startScan(my, query), SEARCH_IDLE_MS);
  };

  windowReplaced = (): void => {
    // Идущий заход считал записи прежнего окна — его итог уже ничей.
    searchGen += 1;
    window.clearTimeout(searchTimer);
    const query = queryEl.value;
    if (query.trim() === '') return;
    // Пересобираем снимок по новому окну: за его пределы лезем только по просьбе —
    // человек сюда только что перешёл, а не просил искать дальше.
    const found = searchFeed(items, query);
    paintHits(found);
    paintStatus(found.length > 0 ? t('feed.search.found', { n: found.length }) : '', false);
  };

  queryEl.addEventListener('input', () => runSearch(queryEl.value));
  // Кнопка поиска шапки чата: включили — поле показано и в фокусе; выключили — поле
  // спрятано, запрос и находки сброшены. Прыжок к записи от поля не зависит.
  function setSearch(on: boolean, byHand: boolean): void {
    searchOn = on;
    searchSlot.hidden = !on;
    try { localStorage.setItem(SEARCH_KEY, on ? '1' : '0'); } catch { /* необязательная настройка */ }
    paintButtons();
    if (on) {
      if (byHand) queryEl.focus();
    } else if (queryEl.value !== '') {
      queryEl.value = '';
      runSearch('');
    }
  }
  moreEl.addEventListener('click', () => {
    searchGen += 1;
    window.clearTimeout(searchTimer);
    startScan(searchGen, queryEl.value);
  });

  // ── Листание вверх ───────────────────────────────────────────────────
  listEl.addEventListener('scroll', () => {
    paintFab();
    if (listEl.scrollTop <= NEAR_TOP) void loadOlder();
    // Хвоста беседы в окне нет (`eof` ложь — так бывает после прыжка к находке):
    // у нижнего края дочитываем вперёд, как у верхнего дочитываем назад. Края не
    // спорят за событие: на беседе короче экрана близки оба сразу, и «или-или»
    // оставило бы хвост недостижимым — опрос у мёртвого агента выключен. Обе
    // подкачки идут одной очередью и каждая сама встаёт на своём краю.
    if (!eof && nearBottom()) void loadNewer();
  });

  // ── Приращение ───────────────────────────────────────────────────────
  // Экран показан — это и вкладка (.th-ws-view вне рабочего пространства нет), и
  // сама страница: в фоне опроса нет.
  const shown = (): boolean => {
    const view = main.closest('.th-ws-view');
    return document.visibilityState === 'visible' && (!view || view.classList.contains('is-active'));
  };
  if (chat) document.addEventListener('visibilitychange', fillViewport);
  // Таймер один, с шагом в секунду: работающий агент опрашивается каждым шагом,
  // остальное время — каждым третьим (ADR 0028).
  let busyAgent = false;
  let sincePoll = 0;
  const timer = window.setInterval(() => {
    sincePoll += FAST_POLL_MS;
    if (!busyAgent && !resumeRead && sincePoll < POLL_MS) return;
    sincePoll = 0;
    // Запросы не копим: пока очередь не пуста, следующего продолжения не просим.
    // Живой экран чата может опережать определитель беседы и его флаг `live`.
    if (disposed || endNotice.ended || queueDepth > 0 || !(resumeRead || live || offline || stateShown || busyAgent) || !shown()) return;
    // Первая загрузка не удалась — продолжать нечего, берём хвост заново.
    void (offline && items.length === 0 && !resumeRead ? enqueue(tailJob) : loadNewer());
  }, FAST_POLL_MS);
  // Корни проводника приехали позже первых записей — пути в них становятся ссылками.
  if (chat) {
    void chat.linker.ready.then(() => {
      if (disposed) return;
      for (const el of itemsEl.querySelectorAll<HTMLElement>('.th-feed__md, .th-feed__tooltext')) {
        linkifyPaths(el, chat.linker);
      }
    });
  }

  paintHeader();
  paintEdge();
  paintFab();
  void enqueue(tailJob);

  // ── Расход сессии: счётчик в шапке ленты ─────────────────────────────
  // Спрашивается при открытии и раз в 30 с, пока вкладка на экране; у агента без
  // возможности `usage` счётчика нет вовсе. Отказ (нет агента, opencode) счётчик прячет.
  const refreshUsage = async (): Promise<void> => {
    if (disposed || endNotice.ended || !(await whenCap('usage', transport)) || disposed || endNotice.ended) return;
    try {
      const res = await sessionUsage(transport, session);
      if (disposed) return;
      usageEl.hidden = !res.ok;
      if (!res.ok) return;
      const line = (u: typeof res.total): Record<string, string> => ({
        time: formatDuration(u.activeMs),
        out: formatTokens(u.output),
        all: formatTokens(allTokens(u)),
      });
      usageEl.textContent = t('feed.usageToday', line(res.today));
      usageEl.title = t('feed.usageTotal', line(res.total));
    } catch {
      // Обрыв связи: прежние цифры остаются, следующий заход спросит снова.
    }
  };
  const usageTimer = window.setInterval(() => {
    if (shown()) void refreshUsage();
  }, 30_000);
  void refreshUsage();

  const saveOffline = iconButton('download', t('offline.save'), () => {
    saveOffline.disabled = true;
    void (async () => {
      try {
        const scope = await confirmedOfflineScope(transport, session);
        if (disposed) return;
        const lease = await offlineStore.registerScope(scope);
        if (disposed) return;
        await offlineStore.save(lease, { session, title: session, sourceLabel: location.host,
          entries: [...items], window: { bof, eof, complete, skipped } });
        const shell = await prepareOfflineShell();
        if (!disposed) toast(t(shell === 'ready' ? 'offline.shellReady' : shell === 'unavailable' ? 'offline.shellUnavailable' : 'offline.shellFailed'));
      } catch { if (!disposed) toast(t('offline.error'), 'error'); }
      finally { if (!disposed) saveOffline.disabled = false; }
    })();
  });
  saveOffline.classList.add('th-feed__tool'); saveOffline.dataset.saveOffline = '';
  head.append(saveOffline);

  const extra = document.createElement('div');
  extra.className = 'th-feed__extra';
  const resultHost = chat?.resultsButton?.parentElement;
  const more = chat && compactPanel(extra, 'dots', t('feed.moreTools'), (mobile, toggle) => {
    toggle.classList.add('th-feed__more');
    head.classList.toggle('is-compact', mobile);
    const filters = [thinkingBtn, actionsBtn, ...(imageToggle ? [imageToggle.button] : [])];
    if (mobile) {
      if (chat.resultsButton) agentEl.after(chat.resultsButton);
      head.append(toggle);
      extra.append(usageEl, ...filters, saveOffline);
      head.after(extra);
    } else {
      if (chat.resultsButton) resultHost?.append(chat.resultsButton);
      tools.before(usageEl);
      stopSlot.before(...filters);
      head.append(saveOffline);
      extra.remove();
    }
  }, false);

  return {
    el: main,
    searchSlot,
    entries: () => [...items],
    transcript: () => transcript,
    awaitingResumeTranscript: () => resumeTranscriptUnconfirmed,
    snapshot: () => ({ entries: [...items], window: { bof, eof, complete, skipped } }),
    loadOlder,
    jumpTo,
    refresh,
    addLocal,
    stateSlot,
    stopSlot,
    refreshQuestions,
    setStateShown: (on) => {
      stateShown = on;
      paintHeader();
    },
    setAgentGone: (on) => {
      if (agentGone === on) return;
      agentGone = on;
      if (on) resumeRead = undefined;
      if (on && noticeReason === 'no-agent') clearNotice();
      paintHeader();
    },
    setBusy: (on) => {
      busyAgent = on;
    },
    teardown: () => {
      disposed = true;
      endNotice.dispose();
      window.clearInterval(usageTimer);
      window.clearInterval(timer);
      window.clearTimeout(highlightTimer);
      window.clearTimeout(searchTimer);
      document.removeEventListener('visibilitychange', fillViewport);
      heightWatch?.disconnect();
      more?.teardown();
      imageToggle?.teardown();
      actionGroups?.reset();
      entryNodes.clear();
      questionViews.clear();
      recordedAnswers.clear();
      sbar?.teardown();
      host.replaceChildren();
    },
  };
}

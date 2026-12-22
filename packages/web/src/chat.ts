// Экран чата — вкладка ленты сессии с агентом (Claude, Codex). Оболочка: каркас сессии
// (полоса сессий и разделов с переключателем вида), переписка из ленты (`mountFeed` в
// режиме чата — оформление, раскрытие действий, ссылки) и именованные места под то, что
// строят следующие таски: полоса состояния, карточка вопроса, окошко терминала и поле
// ввода. Места пустые и ничего не знают о своём содержимом; их заполняет тот, кто ими
// владеет, через `slots`.
//
// Раскладка сверху вниз: [состояние] [переписка] [терминал] [ряд управления] [вопрос]
// [поле ввода]. Переписка занимает всё свободное место и прокручивается сама; остальное —
// по высоте содержимого, поле ввода всегда у нижнего края, карточка вопроса — сразу над ним.

import { onOverlayClosed } from './overlay-events';
import { updateAppBadge } from './app-badge';
import { bellRaised, markBellSeen, unseenBellCount } from './bell-seen';
import { mountComposer, type ComposerHandle } from './chat-composer';
import { createChatImages } from './chat-images';
import { createChatVisualizations } from './chat-visualizations';
import { createChatRichContent } from './chat-rich-content';
import { mountChatActivity } from './chat-activity';
import { mountChatResults } from './chat-results';
import { mountLive, type LiveHandle } from './chat-live';
import { mountTyped } from './chat-typed';
import { bindChatView } from './chat-view';
import { mountFeed, type FeedHandle } from './feed';
import { createPathLinker } from './chat-render';
import { openCreateModal } from './dashboard';
import { t } from './i18n';
import { codexQuestionMode, nativeAnswer, questionQuote, sameQuestion } from './chat-question';
import { termHash } from './routes';
import { mountSessionBar } from './tabs';
import type { Transport } from './transport';
import { renderHoloBar, toast, wireToolbar } from './ui';
import { setSessionViewPref } from './view-pref';

/** Места оболочки. Имя места — и ключ здесь, и `data-slot` в разметке. */
export interface ChatSlots {
  /** Место над перепиской: плашка непроверенной версии агента (`chat-live.ts`). Состояние
   *  агента и «Стоп» стоят не здесь, а в строке шапки переписки. */
  status: HTMLElement;
  /** Карточка вопроса или запроса разрешения и кнопка ожидающего вопроса (`chat-live.ts`) —
   *  сразу над полем ввода; ряд управления встаёт перед этим местом. */
  question: HTMLElement;
  /** Окошко живого терминала для неузнанного экрана (`chat-live.ts`, `chat-term.ts`). */
  terminal: HTMLElement;
  /** Поле ввода (`chat-composer.ts`). */
  composer: HTMLElement;
}

/** Ручка чата: всё, что умела лента (поиск, прыжок, подкачка), плюс места оболочки. */
export interface ChatHandle extends FeedHandle {
  /** Переписка (прежняя лента) — для тех, кому нужен именно её экран. */
  feed: FeedHandle;
  slots: ChatSlots;
  /** Состояние агента с экрана панели: `state()`, `act(action)`, `subscribe(fn)`. Поле
   *  ввода узнаёт по нему, что агент делает, и шлёт действия через него же. */
  live: LiveHandle;
  /** Поле ввода; null — у зрителя без права `write` его нет. */
  composer: ComposerHandle | null;
  /** Связь с агентом сейчас потеряна (переписка на экране остаётся). */
  offline(): boolean;
  /** Чат показан (переключение вида, вкладка сессии, возврат из другого раздела): фокус в
   *  поле ввода — если его не у кого отбирать (см. `claimFocus`). */
  focusInput(): void;
}

function slot(name: keyof ChatSlots): HTMLElement {
  const el = document.createElement('div');
  el.className = `th-chat__slot th-chat__slot--${name}`;
  el.dataset.slot = name;
  el.setAttribute('aria-label', t(`chat.slot.${name}`));
  return el;
}

/** Окна, открытые поверх чата: пока есть хоть одно, фокус у него не отбирают. Окно, которое
 *  уже гаснет (`data-closing`), открытым не считается. */
const OPEN_LAYERS =
  '.th-overlay:not([data-closing]), dialog[open], .th-palette, .th-spanel.is-open, .th-imgview, .th-menu.is-open, .th-visualization__menu:not([hidden]), .th-live__sheet:not([hidden])';

/** Монтирует чат сессии в host. */
/** Не чаще чем раз в столько просят агента погасить флаг звонка tmux: опрос сессий, который
 *  покажет, что флаг погас, идёт раз в три секунды. */
const BELL_ACK_GAP_MS = 5000;

export function mountChat(host: HTMLElement, session: string, transport: Transport): ChatHandle {
  host.replaceChildren();

  const sbar = mountSessionBar({
    transport,
    current: session,
    // Новая сессия открывается так, как её открывают с главной: вид решает вход в сессию.
    onSwitch: (name) => (location.hash = termHash(name)),
    // Нажатие на вкладку уже открытой сессии вид не меняет — возвращает фокус в поле.
    onCurrent: () => claimFocus('shown'),
    onCreate: () => openCreateModal(transport),
    // Шапка сессии — та же, что в виде «Терминал»: настройки и статус подключения.
    tools: true,
  });
  let hideBar = (): void => {};
  const toolbar = document.createElement('div');
  toolbar.className = 'th-holowrap th-slide th-slide--top';
  toolbar.append(renderHoloBar({ active: 'feed', session, transport, onHide: () => hideBar() }));

  const root = document.createElement('main');
  root.className = 'th-chat';
  // Вид (шрифт, размер, интервал) — из настроек терминала, меняется на месте.
  const unbindView = bindChatView(root);

  const offlineEl = document.createElement('div');
  offlineEl.className = 'th-chat__offline';
  offlineEl.setAttribute('role', 'status');
  offlineEl.textContent = t('chat.offline');
  offlineEl.hidden = true;

  // Агент вышел при открытом чате (опрос состояния отвечает `no-agent`): переписка остаётся,
  // писать некому — строка под перепиской и переход в терминал.
  const toTerminal = (): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'th-btn th-chat__to-term';
    btn.textContent = t('chat.toTerminal');
    btn.addEventListener('click', () => {
      setSessionViewPref(session, 'term');
      location.hash = termHash(session);
    });
    return btn;
  };
  const goneEl = document.createElement('div');
  goneEl.className = 'th-chat__gone';
  goneEl.setAttribute('role', 'status');
  const goneText = document.createElement('span');
  goneText.className = 'th-chat__gone-text';
  goneText.textContent = t('chat.noAgent');
  goneEl.append(goneText, toTerminal());
  goneEl.hidden = true;

  const slots: ChatSlots = { status: slot('status'), question: slot('question'), terminal: slot('terminal'), composer: slot('composer') };
  const thread = document.createElement('div');
  thread.className = 'th-chat__thread';
  thread.setAttribute('aria-label', t('chat.thread'));
  // Состояние агента («Работает… · время · токены») — между перепиской и нижней панелью,
  // как строка работы в терминале; название агента остаётся в шапке переписки.
  const stateRow = document.createElement('div');
  stateRow.className = 'th-chat__state';
  root.append(offlineEl, slots.status, thread, stateRow, goneEl, slots.terminal, slots.question, slots.composer);
  // Открытый чат и любое действие в нём — просмотр сессии: её звонок прочитан (как ввод
  // в терминале).
  const seen = (): void => {
    markBellSeen(session);
    updateAppBadge(unseenBellCount());
    ackBell();
  };
  // Флаг звонка в tmux гасит клиент, показавший окно, а чат клиентом tmux не бывает:
  // пока чат на виду и флаг стоит, агента просят погасить его (действие `seen`). Иначе
  // давно прочитанный звонок поднимался бы заново после каждой перезагрузки страницы.
  let liveHandle: LiveHandle | null = null;
  let ackAt = 0;
  const ackBell = (): void => {
    const handle = liveHandle;
    if (!handle || !handle.state() || !bellRaised(session)) return;
    if (transport.clientScope && !transport.clientScope.write) return;
    if (document.visibilityState !== 'visible' || Date.now() - ackAt < BELL_ACK_GAP_MS) return;
    ackAt = Date.now();
    void handle.act({ kind: 'seen' }).catch(() => {});
  };
  seen();
  for (const type of ['pointerdown', 'keydown', 'focusin'] as const) root.addEventListener(type, seen, true);
  host.append(sbar.el, toolbar, root);
  hideBar = wireToolbar({ toolbars: [toolbar], floatMount: root, toggleMount: sbar.toggleSlot }).hide;

  let isOffline = false;
  let sessionEnded = false;
  let disposed = false;
  const readOnly = !!transport.clientScope && !transport.clientScope.write;
  const onSessionEnded = (): void => { sessionEnded = true; composer?.setDisabled(true); feed.refreshQuestions(); };
  // Пути картинок в сообщениях — миниатюрами; окно просмотра встаёт в границах области чата.
  const images = createChatImages(root, session, transport);
  const rich = createChatRichContent(root, session, transport, (text) => {
    if (!composer) return;
    composer.setText([composer.text(), text].filter(Boolean).join(' ')); composer.focus();
  });
  const activityHost = document.createElement('div'); activityHost.className='th-chat__meta';root.insertBefore(activityHost, thread);
  const activity = mountChatActivity(activityHost);
  const results=mountChatResults(root,session,transport,{jumpTo:(cursor)=>feed.jumpTo(cursor)});
  activityHost.append(results.button);
  const visualizations = createChatVisualizations(root, transport, {
    session,
    onState: () => composer?.refreshContext?.(),
    prepareFollowUp: (prompt) => composer?.prepare?.(prompt) ?? prompt,
    onFollowUp: (prompt) => composer?.submitExternal?.(prompt) ?? Promise.resolve(false),
  });
  const feed = mountFeed(thread, session, transport, {
    resultsButton: results.button,
    onSessionEnded,
    linker: createPathLinker(transport, session),
    images,
    visualization: visualizations.render,
    rich,
    onEntries: (entries, complete) => { activity.update(entries, complete); results.update(entries,complete); composer?.refreshContext?.(); },
    onTranscript: () => composer?.transcriptReady(),
    onReset: ()=>results.reset(),
    onConversationChanged: () => composer?.conversationChanged(),
    onResult: (entry)=>results.add(entry),
    questionMode: (question, codex) => {
      if (readOnly || sessionEnded) return 'unavailable';
      return codex ? codexQuestionMode(question, liveHandle?.state() ?? null) : 'native';
    },
    onAnswer: async (entry, question, pick, offered) => {
      const handle = liveHandle;
      if (!handle || readOnly || sessionEnded) return false;
      const transcript = feed.transcript();
      const current = () => !disposed && !sessionEnded && feed.transcript() === transcript &&
        feed.entries().includes(entry) && question.answer === undefined;
      try {
        const observed = await transport.live(session);
        if (!current()) return false;
        if (!observed.ok) { await handle.refresh(); return false; }
        let screen = observed.screen;
        const codex = entry.tool === 'request_user_input' || entry.tool === 'request_user_input_async';
        if (codex) {
          const mode = codexQuestionMode(question, observed);
          if (mode === 'message' && offered === 'message') {
            const reply = questionQuote(question.text) + ('text' in pick ? pick.text : pick.label);
            const sent = await composer?.submitExternal?.(reply);
            if (!sent && current()) toast(t('chat.question.failed'), 'error');
            return sent ? 'message' : false;
          }
          if (mode === 'unavailable' || mode === 'message' || offered === 'message') {
            await handle.refresh();
            return false;
          }
        }
        if (screen.pending && screen.kind !== 'question') {
          const opened = await handle.act({ kind: 'show-question' });
          if (!current() || !opened.ok) { await handle.refresh(); return false; }
          screen = opened.screen;
        }
        const q = screen.kind === 'question' ? screen.question : undefined;
        const action = q && !q.multi && (!codex || sameQuestion(question, q)) ? nativeAnswer(q, pick) : undefined;
        if (!action) {
          toast(t(codex ? 'chat.question.other' : 'chat.question.gone'), 'info');
          await handle.refresh();
          return false;
        }
        const res = await handle.act(action);
        if (!res.ok) { await handle.refresh(); toast(t('chat.question.failed'), 'error'); }
        else feed.refresh();
        return res.ok ? 'native' : false;
      } catch {
        if (!disposed) toast(t('chat.live.actFailed'), 'error');
        return false;
      }
    },
    onConnection: (ok) => {
      // Связь есть — миниатюры, не дошедшие из-за сбоя, спрашиваются заново (сбой мог
      // прийтись между опросами, и переписка его не заметила).
      if (ok) images.retry();
      if (ok && isOffline) rich.retry();
      if (ok && isOffline) visualizations.retry();
      isOffline = !ok;
      offlineEl.hidden = ok;
      sbar.setConn(ok ? 'connected' : 'reconnecting');
    },
    emptyState: (reason) => {
      const box = document.createElement('div');
      box.className = 'th-chat__empty';
      const text = document.createElement('p');
      text.className = 'th-chat__empty-text';
      if (reason === 'no-transcript') {
        text.textContent = t('chat.empty');
        box.append(text);
        return box;
      }
      text.textContent = t('chat.noAgent');
      const hint = document.createElement('p');
      hint.className = 'th-chat__empty-hint';
      hint.textContent = t('chat.noAgentHint');
      box.append(text, hint, toTerminal());
      // Пустое состояние уже говорит «агент не запущен»: строка под перепиской его не повторяет.
      queueMicrotask(() => syncGone());
      return box;
    },
  });

  // Живая часть: смена состояния агента сразу тянет приращение переписки. Агента нет
  // (opencode, оболочка) — запрос живого экрана отвечает отказом, и полосы не видно.
  // Состояние с экрана (слово состояния, время, токены, «Стоп») стоит в строке шапки
  // переписки; пока оно показано, подпись шапки «Агент работает» не дублируется.
  // Окно терминала закрылось — фокус возвращается в поле ввода. Не перехватывается у
  // поля своего ответа карточки вопроса; на телефоне (грубый указатель) — только при
  // закрытии кнопкой: иначе клавиатура выскакивала бы сама.
  let composer: ComposerHandle | null = null;
  // Все правила фокуса поля ввода — здесь, чтобы показ чата, нажатие на текущую вкладку и
  // закрытие окна терминала не спорили. Не перехватывается никогда: у поля своего ответа
  // карточки вопроса. Не перехватывается без нажатия кнопки: у открытого окна (настройки,
  // сведения, окно сессий), палитры и поля поиска по беседе.
  const claimFocus = (why: 'shown' | 'returned' | 'term-auto' | 'term-button'): void => {
    if (!composer) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.th-live-q__free')) return;
    if (why === 'term-button') {
      composer.focus();
      return;
    }
    if (document.querySelector(OPEN_LAYERS)) return;
    if (why === 'returned') {
      const pane = root.closest('.th-split__pane');
      if (pane && !pane.contains(document.activeElement)) return;
      // Окно поверх чата закрылось либо человек вернулся на вкладку браузера: чат на экране —
      // фокус в поле ввода, откуда бы он ни вернулся (окно отдаёт его кнопке, что его открыла).
      const view = root.closest('.th-ws-view');
      if (!root.isConnected || (view && !view.classList.contains('is-active'))) return;
      if (document.visibilityState === 'hidden') return;
      composer.focus({ quiet: true });
      return;
    }
    if (active instanceof Element && active.closest('.th-feed__search')) return;
    if (why === 'shown') {
      // На телефоне — без самопоявления клавиатуры (ADR 0010): она выходит по касанию поля.
      composer.focus({ quiet: true });
      return;
    }
    // Окно свернулось само. На телефоне фокус не трогаем вовсе; иначе берём, только если
    // он был нигде или в самом окне терминала.
    if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) return;
    const free = !active || active === document.body || active === document.documentElement;
    if (free || (active instanceof Element && active.closest('.th-chat-term'))) composer.focus();
  };
  const onTerminalClosed = (byButton: boolean): void => claimFocus(byButton ? 'term-button' : 'term-auto');
  // Закрытие любого окна поверх чата и возврат на вкладку — один путь. Фокус берётся
  // после того, как окно вернуло его своей кнопке и если поверх не осталось другого окна.
  let returnTimer = 0;
  const onReturned = (): void => {
    window.clearTimeout(returnTimer);
    returnTimer = window.setTimeout(() => claimFocus('returned'), 0);
  };
  const onVisible = (): void => {
    if (document.visibilityState !== 'hidden') onReturned();
  };
  const offOverlay = onOverlayClosed(onReturned);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onReturned);
  // Агента в панели нет — по опросу состояния, а не по ленте: её `live` отстаёт, и шапка
  // называла вышедшего агента работающим. Агент вернулся — всё оживает тем же опросом.
  let wasGone = false;
  const syncGone = (): void => {
    const gone = liveHandle?.absent() ?? false;
    const native = liveHandle?.state()?.screen.native;
    feed.setAgentGone(gone);
    composer?.setDisabled(sessionEnded || gone || (!!native && !native.report));
    goneEl.hidden = !gone || !!thread.querySelector('.th-chat__empty .th-chat__to-term');
    if (wasGone && !gone) claimFocus('returned');
    wasGone = gone;
  };
  const live = (liveHandle = mountLive({ ...slots, head: stateRow, stop: feed.stopSlot, onTerminalClosed, onSessionEnded }, session, transport, (state, changed, resumed) => {
    syncGone();
    feed.refreshQuestions();
    ackBell();
    feed.setStateShown(state !== null);
    // Пока агент работает, переписка дочитывается раз в секунду.
    feed.setBusy(state?.screen.kind === 'working');
    if (changed || resumed) feed.refresh(resumed);
  }));

  // Поле ввода — тем, у кого есть право ввода; зрителю места под него нет вовсе.
  composer = readOnly ? null : mountComposer(slots.composer, session, { transport, live, thread: feed, context: visualizations.context });

  // Текст, набранный в строке агента в терминале, виден над полем (и зрителю — без кнопки).
  // Строка встаёт над рядом управления: тот остаётся вплотную к полю.
  const typed = mountTyped(root.querySelector<HTMLElement>('.th-live__controls') ?? slots.composer, { live, field: composer });

  return {
    ...feed,
    el: root,
    feed,
    slots,
    live,
    composer,
    offline: () => isOffline,
    focusInput: () => claimFocus('shown'),
    teardown: () => {
      disposed = true;
      offOverlay();
      window.clearTimeout(returnTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onReturned);
      unbindView();
      typed.teardown();
      composer?.teardown();
      live.teardown();
      images.teardown();
      visualizations.teardown();
      rich.teardown();
      activity.teardown();
      results.teardown();
      feed.teardown();
      sbar.teardown();
      host.replaceChildren();
    },
  };
}

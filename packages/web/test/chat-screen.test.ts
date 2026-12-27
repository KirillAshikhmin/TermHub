// @vitest-environment happy-dom
// Экран чата: оболочка вокруг ленты — переписка с оформлением, раскрытие действий,
// пути ссылками, пустые состояния, обрыв связи, слоты для полос следующих тасков.
// Транспорт подделан (единственный шов), страницы написаны руками по interfaces.md.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCaps } from '../src/capabilities';
import { mountChat } from '../src/chat';
import { createDraftStore } from '../src/draft-store';
import { setLang, t } from '../src/i18n';
import type { DetailResult, FeedEntry, FeedOptions, FeedPage, FeedResult, Transport } from '../src/transport';
import { sessionViewPref } from '../src/view-pref';

function page(over: Partial<FeedPage> = {}): FeedPage {
  return { ok: true, agent: 'claude', entries: [], head: 'h', tail: 'tl', bof: true, eof: true, complete: true, live: false, skipped: 0, ...over };
}

interface Fixture {
  transport: Transport;
  detailCalls: string[];
  feedCalls: FeedOptions[];
}

function fixture(
  answer: () => FeedResult | Promise<FeedResult>,
  detail: (cursor: string) => DetailResult = () => ({ ok: true, output: 'PASS' }),
  clientScope: unknown = null,
): Fixture {
  const detailCalls: string[] = [];
  const feedCalls: FeedOptions[] = [];
  const transport = {
    mode: 'lan',
    clientScope,
    capabilities: async () => ['feed', 'chat'],
    gradle: async () => null,
    list: async () => [{ name: 'work', command: 'claude', path: '/root/a', title: '' }],
    dirs: async () => [{ root: '/root/a', dirs: [] }],
    feed: async (_s: string, opts: FeedOptions = {}) => {
      feedCalls.push(opts);
      return answer();
    },
    feedDetail: async (_s: string, cursor: string) => {
      detailCalls.push(cursor);
      return detail(cursor);
    },
  } as unknown as Transport;
  return { transport, detailCalls, feedCalls };
}

let host: HTMLElement;
beforeEach(() => {
  localStorage.clear();
  setLang('ru');
  forgetCaps();
  location.hash = '';
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => vi.useRealTimers());

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};

const HUMAN: FeedEntry = { id: 'h', at: 1_700_000_000_000, kind: 'human', text: 'запусти тесты', cursor: '1:0' };
const AGENT: FeedEntry = {
  id: 'a',
  at: 1_700_000_001_000,
  kind: 'agent',
  text: '# Итог\n\nПравка в /root/a/src/x.ts, см. https://example.com.\n\n```ts\nconst a = 1;\n```',
  cursor: '1:10',
};
const TOOL: FeedEntry = { id: 't', at: 1_700_000_002_000, kind: 'tool', tool: 'Bash', text: 'Bash npm test /root/a/run.sh', cursor: '1:20', detail: true };
const PLAIN_TOOL: FeedEntry = { id: 't2', at: 1_700_000_003_000, kind: 'tool', tool: 'Read', text: 'Read x.ts', cursor: '1:30' };

describe('шапка сессии в виде «Чат»', () => {
  it('та же, что у терминала: шестерёнка настроек и статус подключения стоят в шапке', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN] }));
    const chat = mountChat(host, 'work', transport);
    const bar = host.querySelector('.th-termbar')!;
    const gear = bar.querySelector<HTMLButtonElement>('.th-termbar__view')!;
    const conn = bar.querySelector<HTMLElement>('.th-conn-dot')!;
    expect(gear.getAttribute('aria-label')).toBe(t('termview.title'));
    await flush();
    expect(conn.classList.contains('is-connected')).toBe(true);
    expect(conn.getAttribute('aria-label')).toBe(t('term.statusConnected'));
    chat.teardown();
  });

  it('шестерёнка открывает настройки, и смена размера шрифта в них меняет чат сразу', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    const before = chat.el.style.getPropertyValue('--chat-fs');
    host.querySelector<HTMLButtonElement>('.th-termbar__view')!.click();
    const win = document.querySelector('.th-termview')!;
    expect(win).not.toBeNull();
    win.querySelectorAll<HTMLButtonElement>('.th-termview__stepper button')[1]!.click();
    expect(chat.el.style.getPropertyValue('--chat-fs')).not.toBe(before);
    chat.teardown();
  });

  it('связь с агентом пропала — статус говорит «переподключение»; вернулась — снова «установлено»', async () => {
    let fail = false;
    const { transport } = fixture(() => {
      if (fail) throw new Error('offline');
      return page({ entries: [HUMAN], live: true });
    });
    const chat = mountChat(host, 'work', transport);
    await flush();
    const conn = host.querySelector<HTMLElement>('.th-conn-dot')!;
    fail = true;
    chat.feed.refresh();
    await flush();
    expect(conn.classList.contains('is-reconnecting')).toBe(true);
    expect(conn.title).toBe(t('term.statusReconnecting'));
    fail = false;
    chat.feed.refresh();
    await flush();
    expect(conn.classList.contains('is-connected')).toBe(true);
    chat.teardown();
  });
});

describe('оболочка чата', () => {
  it('показывает время записи до минут и полную локальную дату по наведению для разных видов сообщений', async () => {
    const date = new Date(2026, 11, 6, 7, 8, 9);
    const at = date.getTime();
    const entries: FeedEntry[] = [
      HUMAN, AGENT, { ...TOOL, assets: [{ kind: 'resource', name: 'test.txt', path: '/root/a/test.txt' }] },
      PLAIN_TOOL, { id: 'q', kind: 'tool', text: '', at, questions: [{ text: 'Which one?' }] },
      { id: 'think', kind: 'thinking', at, text: 'Consider this' }, { id: 'note', kind: 'note', at, text: 'Event' },
    ];
    const { transport } = fixture(() => page({ entries: [
      ...entries.map(entry => ({ ...entry, at })), { ...HUMAN, id: 'undated', cursor: 'unknown', at: 0 },
    ] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    for (const selector of ['.th-feed__entry--human', '.th-feed__entry--agent', '.th-tool__head',
      '.th-rich-card', '.th-chat-actions__summary', '.th-q', '.th-feed__entry--thinking', '.th-feed__entry--note']) {
      const time = host.querySelector<HTMLTimeElement>(selector + ' time');
      expect(time?.textContent, selector).toBe('07:08');
      expect(time?.title, selector).toBe('06.12.2026 07:08:09');
      expect(time?.dateTime, selector).toBe(date.toISOString());
    }
    expect(host.querySelector('[data-cursor="unknown"] time')).toBeNull();
    chat.teardown();
  });

  it('переписка: человек — своя запись без подписи «кто», агент — markdown с кодом, копированием и ссылками', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN, AGENT] }));
    const chat = mountChat(host, 'work', transport);
    await flush();

    const human = host.querySelector('.th-feed__entry--human')!;
    expect(human.querySelector('.th-feed__text')!.textContent).toBe('запусти тесты');
    expect(human.querySelector('.th-feed__who')).toBeNull();

    const agent = host.querySelector('.th-feed__entry--agent')!;
    expect(agent.querySelector('h1')!.textContent).toBe('Итог');
    expect(agent.querySelector('pre button.th-md__copy')).not.toBeNull();
    expect(agent.querySelector('a.th-md__link')!.getAttribute('href')).toBe('https://example.com');
    // путь внутри корня /root/a — ссылка на проводник сессии (корни приезжают позже записей)
    const path = agent.querySelector<HTMLAnchorElement>('a.th-path')!;
    expect(path.textContent).toBe('/root/a/src/x.ts');
    expect(path.getAttribute('href')).toBe('#/sfiles/work/src%2Fx.ts');
    chat.teardown();
  });

  it('гость без права files: пути — обычный текст', async () => {
    const { transport } = fixture(() => page({ entries: [AGENT] }), undefined, { write: false, files: false });
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(host.querySelector('a.th-path')).toBeNull();
    expect(host.querySelector('.th-feed__entry--agent')!.textContent).toContain('/root/a/src/x.ts');
    chat.teardown();
  });

  it('действие раскрывается только когда у записи есть подробности; запрос — по курсору записи', async () => {
    const { transport, detailCalls } = fixture(() => page({ entries: [TOOL, PLAIN_TOOL] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    const rows = host.querySelectorAll<HTMLElement>('.th-feed__entry--tool');
    expect(rows[1]!.querySelector('.th-tool__head')).toBeNull(); // detail не заявлен — обычная строка
    rows[0]!.querySelector<HTMLElement>('.th-tool__head')!.click();
    await flush();
    expect(detailCalls).toEqual(['1:20']);
    expect(rows[0]!.querySelector('.th-tool__output')!.textContent).toBe('PASS');
    // путь в строке действия — ссылка, а клик по нему не раскрывает строку
    const link = rows[0]!.querySelector<HTMLAnchorElement>('.th-feed__tooltext a.th-path')!;
    expect(link.textContent).toBe('/root/a/run.sh');
    chat.teardown();
  });

  it('строка действия: метка исхода и подсветка команды оболочки; без исхода метки нет, путь остаётся ссылкой', async () => {
    const failed: FeedEntry = { ...TOOL, result: { state: 'failed', exit: 1 } };
    const { transport } = fixture(() => page({ entries: [failed, { ...PLAIN_TOOL, tool: 'Read' }] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    const rows = host.querySelectorAll<HTMLElement>('.th-feed__entry--tool');
    // Подсветка — ленивый чанк highlight.js: ждём её результат (и повторную расстановку ссылок), а не время.
    await vi.waitFor(() => {
      expect(rows[0]!.querySelector('.th-feed__tooltext.th-sh a.th-path')).not.toBeNull();
    }, { timeout: 10_000 });
    const mark = rows[0]!.querySelector<HTMLElement>('.th-tool__mark')!;
    expect(mark.classList.contains('is-failed')).toBe(true);
    expect(mark.textContent).toBe('код 1');
    expect(rows[1]!.querySelector('.th-tool__mark')).toBeNull();
    const what = rows[0]!.querySelector('.th-feed__tooltext')!;
    expect(what.querySelector('.th-sh-cmd, .hljs-built_in')!.textContent).toBe('npm');
    expect(what.textContent).toBe('npm test /root/a/run.sh');
    expect(what.querySelector('a.th-path')!.textContent).toBe('/root/a/run.sh');
    expect(rows[1]!.querySelector('.th-feed__tooltext .th-sh-cmd')).toBeNull(); // Read — не оболочка
    chat.teardown();
  });

  it('беседы ещё нет: приглашение написать запрос, а не ошибка', async () => {
    const { transport } = fixture(() => ({ ok: false, reason: 'no-transcript', detail: '' }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(host.querySelector('.th-chat__empty')!.textContent).toContain(t('chat.empty'));
    expect(host.querySelector('.th-loaderror')).toBeNull();
    chat.teardown();
  });

  it('пока Codex не назвал свою беседу, чат показывает ожидание истории без ошибки', async () => {
    const { transport } = fixture(() => ({ ok: false, reason: 'transcript-pending', detail: 'ambiguous' }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(host.querySelector('.th-chat__empty')?.textContent).toContain(t('chat.pendingHistory'));
    expect(host.querySelector('.th-loaderror')).toBeNull();
    chat.teardown();
  });

  it('агент вышел: «агент не запущен» и переход в терминал, который запоминает выбор', async () => {
    const { transport } = fixture(() => ({ ok: false, reason: 'no-agent', detail: '' }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(host.querySelector('.th-chat__empty')!.textContent).toContain(t('chat.noAgent'));
    host.querySelector<HTMLButtonElement>('.th-chat__to-term')!.click();
    expect(location.hash).toBe('#/term/work');
    expect(sessionViewPref('work')).toBe('term');
    chat.teardown();
  });

  it('агент вышел при открытом чате: шапка не называет его работающим, «агент не запущен» с переходом в терминал, поле неактивно; вернулся — чат оживает', async () => {
    let feedGone = false;
    const { transport } = fixture(() =>
      feedGone ? { ok: false, reason: 'no-agent', detail: '' } : page({ entries: [HUMAN, AGENT], live: true }),
    );
    let liveAnswer: unknown = { ok: true, agent: 'claude', tested: true, screen: { kind: 'idle' }, modes: [], models: [] };
    (transport as unknown as { live: () => Promise<unknown> }).live = async () => liveAnswer;
    const chat = mountChat(host, 'work', transport);
    await flush();
    const field = host.querySelector<HTMLTextAreaElement>('.th-composer__field')!;
    const send = host.querySelector<HTMLButtonElement>('.th-composer__send')!;
    const gone = (): HTMLElement => host.querySelector<HTMLElement>('.th-chat__gone')!;
    const working = (): HTMLElement => host.querySelector<HTMLElement>('.th-feed__live')!;
    expect(gone().hidden).toBe(true);
    expect(field.disabled).toBe(false);
    field.value = 'недописанный запрос';
    field.dispatchEvent(new Event('input'));
    expect(send.disabled).toBe(false);

    // Опрос состояния отвечает `no-agent`, а лента ещё называет агента живым.
    liveAnswer = { ok: false, reason: 'no-agent', detail: 'the agent has left the pane' };
    await chat.live.refresh();
    expect(working().hidden).toBe(true);
    expect(host.querySelector<HTMLElement>('.th-live__bar')!.hidden).toBe(true);
    expect(gone().hidden).toBe(false);
    expect(gone().textContent).toContain(t('chat.noAgent'));
    expect(field.disabled).toBe(true);
    expect(send.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('.th-composer__attach')!.disabled).toBe(true);
    // Лента узнала о том же: своей строки отказа под перепиской она не показывает.
    feedGone = true;
    chat.feed.refresh();
    await flush();
    expect(host.textContent).not.toContain(t('feed.fail.noAgent'));
    expect(host.querySelectorAll('.th-feed__entry').length).toBe(2);
    feedGone = false;

    // Агент вернулся: чат оживает сам, набранное на месте.
    liveAnswer = { ok: true, agent: 'claude', tested: true, screen: { kind: 'idle' }, modes: [], models: [] };
    await chat.live.refresh();
    expect(gone().hidden).toBe(true);
    expect(field.disabled).toBe(false);
    expect(field.value).toBe('недописанный запрос');
    expect(send.disabled).toBe(false);

    liveAnswer = { ok: false, reason: 'no-agent', detail: '' };
    await chat.live.refresh();
    gone().querySelector<HTMLButtonElement>('.th-chat__to-term')!.click();
    expect(location.hash).toBe('#/term/work');
    expect(sessionViewPref('work')).toBe('term');
    chat.teardown();
  });

  it('пустая беседа без агента: «агент не запущен» сказано один раз — пустым состоянием', async () => {
    const { transport } = fixture(() => ({ ok: false, reason: 'no-agent', detail: '' }));
    (transport as unknown as { live: () => Promise<unknown> }).live = async () => ({ ok: false, reason: 'no-agent', detail: '' });
    const chat = mountChat(host, 'work', transport);
    await flush();
    await chat.live.refresh();
    expect(host.querySelector('.th-chat__empty')!.textContent).toContain(t('chat.noAgent'));
    expect(host.querySelector<HTMLElement>('.th-chat__gone')!.hidden).toBe(true);
    expect(host.querySelector<HTMLTextAreaElement>('.th-composer__field')!.disabled).toBe(true);
    chat.teardown();
  });

  it('обрыв связи оставляет переписку и говорит «нет связи»; вернулась связь — плашка уходит', async () => {
    vi.useFakeTimers();
    let broken = false;
    const { transport } = fixture(async () => {
      if (broken) throw new Error('relay disconnected');
      return page({ entries: [HUMAN, AGENT], live: true });
    });
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    expect(host.querySelectorAll('.th-feed__entry').length).toBe(2);
    expect(host.querySelector<HTMLElement>('.th-chat__offline')!.hidden).toBe(true);

    broken = true;
    await vi.advanceTimersByTimeAsync(3100); // опрос приращения
    expect(host.querySelector<HTMLElement>('.th-chat__offline')!.hidden).toBe(false);
    expect(host.querySelector('.th-chat__offline')!.textContent).toBe(t('chat.offline'));
    expect(host.querySelectorAll('.th-feed__entry').length).toBe(2); // переписка на месте

    broken = false;
    await vi.advanceTimersByTimeAsync(3100);
    expect(host.querySelector<HTMLElement>('.th-chat__offline')!.hidden).toBe(true);
    chat.teardown();
  });

  it('обрыв при НЕ работающем агенте: опрос идёт, пока связи нет, и сам снимает плашку; при целой связи опроса нет', async () => {
    vi.useFakeTimers();
    let broken = false;
    const { transport, feedCalls } = fixture(async () => {
      if (broken) throw new Error('x');
      return page({ entries: [HUMAN], live: false, bof: false });
    });
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    const base = feedCalls.length;
    await vi.advanceTimersByTimeAsync(9000);
    expect(feedCalls.length).toBe(base); // агент не работает, связь цела — опроса нет

    broken = true;
    void chat.loadOlder(); // листание назад упёрлось в обрыв
    await vi.advanceTimersByTimeAsync(10);
    expect(host.querySelector<HTMLElement>('.th-chat__offline')!.hidden).toBe(false);

    broken = false;
    await vi.advanceTimersByTimeAsync(3100);
    expect(host.querySelector<HTMLElement>('.th-chat__offline')!.hidden).toBe(true);
    chat.teardown();
  });

  it('замена транскрипта по устаревшему курсору очищает прежние результаты',async()=>{
    let replaced=false, stale=false;
    const {transport}=fixture(()=>{
      if(replaced&&!stale){stale=true;return {ok:false,reason:'cursor-stale',detail:''};}
      return page({entries:[{...AGENT,id:replaced?'new':'old',cursor:replaced?'new':'old',text:replaced?'[New](/root/a/new.pdf)':'[Old](/root/a/old.pdf)'}]});
    });
    const chat=mountChat(host,'work',transport);await flush();
    host.querySelector<HTMLButtonElement>('.th-chat-results__toggle')!.click();
    expect(host.querySelector('.th-chat-results__list')?.textContent).toContain('old.pdf');
    replaced=true;chat.refresh();await flush();
    expect(host.querySelector('.th-chat-results__list')?.textContent).not.toContain('old.pdf');
    expect(host.querySelector('.th-chat-results__list')?.textContent).toContain('new.pdf');
    chat.teardown();
  });

  it('refreshes the transcript after resume even when a feed read was already in flight', async () => {
    let pageId = 'old';
    let delayNext = false;
    let release: (() => void) | undefined;
    const fx = fixture(() => page({ tail: pageId, entries: [{ ...AGENT, id: pageId, cursor: pageId, text: pageId }] }));
    const feed = fx.transport.feed;
    fx.transport.feed = async (session, opts) => {
      if (opts?.after === 'old' && delayNext) {
        delayNext = false;
        await new Promise<void>((resolve) => { release = resolve; });
        return page({ tail: 'old' });
      }
      if (opts?.after === 'old' && pageId === 'new') return { ok: false, reason: 'cursor-stale', detail: '' };
      return feed(session, opts);
    };
    const menu = {
      kind: 'menu', menu: 'resume',
      resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'New', selected: true }] },
    } as const;
    fx.transport.live = async () => ({ ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: {
      ...menu, resume: { ...menu.resume, entries: [...menu.resume.entries] },
    } });
    fx.transport.act = async (_session, action) => {
      if (action.kind === 'resume') pageId = 'new';
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', fx.transport);
    await flush();
    expect(chat.entries().map((entry) => entry.id)).toEqual(['old']);
    // Задерживаем запрос по прежнему курсору в момент выбора беседы.
    delayNext = true;
    chat.refresh();
    await flush();
    expect(release).toBeDefined();
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await flush();
    release!();
    await flush();
    expect(chat.entries().map((entry) => entry.id)).toEqual(['new']);
    expect(host.querySelector('.th-resume')).toBeNull();
    chat.teardown();
  });

  it('removes old local rows and disables even a captured Retry when resuming', async () => {
    const fx = fixture(() => page({ entries: [AGENT] }));
    const resume = {
      kind: 'menu' as const, menu: 'resume',
      resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'Next thread', selected: true }] },
    };
    let picked = false;
    fx.transport.live = async () => ({
      ok: true, agent: 'claude', tested: true, models: [], modes: [], screen: picked ? { kind: 'idle' } : resume,
    });
    fx.transport.act = async () => {
      picked = true;
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', fx.transport);
    await flush();
    const run = vi.fn();
    chat.addLocal('/resume', 'command');
    const old = chat.addLocal('Previous failed prompt');
    old.set('failed', { actions: [{ label: 'Retry', run }] });
    const retry = host.querySelector<HTMLButtonElement>('.th-feed__local-btn')!;
    expect(host.querySelectorAll('.th-feed__entry[data-state]')).toHaveLength(2);
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await flush();
    expect(host.querySelectorAll('.th-feed__entry[data-state]')).toHaveLength(0);
    retry.click();
    expect(run).not.toHaveBeenCalled();
    chat.teardown();
  });

  it.each([1200, 10000])('reads a cursorless tail for a selected fork after a resolver delay of %d ms', async (delay) => {
    vi.useFakeTimers();
    const requested: FeedOptions[] = [];
    const parent = page({ head: 'parent', tail: 'parent', transcript: 'parent',
      entries: [{ ...AGENT, id: 'parent', cursor: 'parent', text: 'parent' }] });
    const child = page({ live: true, head: 'parent', tail: 'child', transcript: 'child',
      entries: [...parent.entries, { ...AGENT, id: 'child', cursor: 'child', text: 'child' }] });
    const fx = fixture(() => parent);
    let selected = false;
    let readyAt = Infinity;
    fx.transport.feed = async (_session, opts = {}) => {
      if (opts.limit === undefined) return parent;
      requested.push(opts);
      if (!selected) return parent;
      if (Date.now() < readyAt) return opts.after ? { ...parent, entries: [] } : parent;
      if (opts.after && opts.after === 'parent') return { ...parent, transcript: 'child', entries: [] };
      return child;
    };
    fx.transport.live = async () => ({
      ok: true, agent: 'codex', tested: true, modes: [], models: [], screen: selected ? { kind: 'idle' } : {
        kind: 'menu', menu: 'resume',
        resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'Fork', selected: true }] },
      },
    });
    fx.transport.act = async (_session, action) => {
      if (action.kind === 'resume') {
        selected = true;
        readyAt = Date.now() + delay;
      }
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', fx.transport);
    await vi.advanceTimersByTimeAsync(10);
    requested.length = 0;
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(requested[0]).not.toHaveProperty('after');
    expect(chat.entries().map(({ id }) => id)).toEqual(['parent']);
    await vi.advanceTimersByTimeAsync(delay + 2100);
    expect(requested.filter((request) => request.after === undefined).length).toBeGreaterThan(1);
    expect(chat.entries().map(({ id }) => id)).toEqual(['parent', 'child']);
    chat.teardown();
  });

  it('disables a Retry added after reselecting the same transcript when a later external switch arrives', async () => {
    vi.useFakeTimers();
    let transcript = 'a';
    let picked = false;
    const fx = fixture(() => page({ live: true, transcript, entries: [{ ...AGENT, id: transcript }] }));
    fx.transport.live = async () => ({
      ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: picked ? { kind: 'idle' } : {
        kind: 'menu', menu: 'resume',
        resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'A', selected: true }] },
      },
    });
    fx.transport.act = async () => {
      picked = true;
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', fx.transport);
    await vi.advanceTimersByTimeAsync(10);
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await vi.advanceTimersByTimeAsync(9100);
    expect(chat.entries().map(({ id }) => id)).toEqual(['a']);

    const run = vi.fn();
    chat.addLocal('Old failed prompt', 'failed').set('failed', { actions: [{ label: 'Retry', run }] });
    const retry = host.querySelector<HTMLButtonElement>('.th-feed__local-btn')!;
    chat.refresh();
    await vi.advanceTimersByTimeAsync(10);
    expect(retry.isConnected).toBe(true);
    transcript = 'b';
    chat.refresh();
    await vi.advanceTimersByTimeAsync(10);
    expect(chat.entries().map(({ id }) => id)).toEqual(['b']);
    retry.click();
    expect(run).not.toHaveBeenCalled();
    expect(retry.isConnected).toBe(false);
    chat.teardown();
  });

  it('prevents retrying a late busy reply in B after locally reselecting A', async () => {
    vi.useFakeTimers();
    let transcript = 'a';
    let selected = false;
    let finish: (() => void) | undefined;
    const sends: string[] = [];
    const { transport } = fixture(() => page({ live: true, transcript, entries: [{ ...AGENT, id: transcript }] }));
    transport.live = async () => ({
      ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: selected ? { kind: 'idle' } : {
        kind: 'menu', menu: 'resume',
        resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'A', selected: true }] },
      },
    });
    transport.act = async (_session, action) => {
      if (action.kind === 'resume') selected = true;
      if (action.kind === 'prompt') {
        sends.push(transcript);
        if (transcript === 'a') await new Promise<void>((resolve) => { finish = resolve; });
        return { ok: false, reason: 'busy', detail: '' };
      }
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await vi.advanceTimersByTimeAsync(10);
    chat.composer!.setText('Prompt from A');
    host.querySelector<HTMLButtonElement>('.th-composer__send')!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(sends).toEqual(['a']);

    transcript = 'b';
    chat.refresh();
    await vi.advanceTimersByTimeAsync(10);
    expect(chat.entries().map(({ id }) => id)).toEqual(['b']);
    finish!();
    await vi.advanceTimersByTimeAsync(10);
    const retry = [...host.querySelectorAll<HTMLButtonElement>('.th-feed__local-btn')]
      .find((button) => button.textContent === t('chat.composer.retry'));
    retry?.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(sends).toEqual(['a']);
    expect(retry).toBeUndefined();
    host.querySelector<HTMLButtonElement>('.th-composer__recovery button')!.click();
    expect(chat.composer!.text()).toBe('Prompt from A');
    chat.teardown();
  });

  it('preserves a pending send started in B when another tab observes A to B, including across reload', async () => {
    vi.useFakeTimers();
    let transcript = 'a';
    let finish: (() => void) | undefined;
    const answer = () => page({ live: true, transcript, entries: [{ ...AGENT, id: transcript }] });
    const sender = fixture(answer).transport;
    sender.live = async () => ({
      ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: transcript === 'b' ? { kind: 'idle' } : {
        kind: 'menu', menu: 'resume',
        resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'B', selected: true }] },
      },
    });
    sender.act = async (_session, action) => {
      if (action.kind === 'resume') transcript = 'b';
      if (action.kind === 'prompt') await new Promise<void>((resolve) => { finish = resolve; });
      return { ok: true, screen: { kind: 'idle' } };
    };
    const other = fixture(answer).transport;
    other.live = async () => ({ ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: { kind: 'idle' } });
    const otherHost = document.body.appendChild(document.createElement('div'));
    const first = mountChat(host, 'work', sender);
    const second = mountChat(otherHost, 'work', other);
    await vi.advanceTimersByTimeAsync(10);
    expect(second.entries().map(({ id }) => id)).toEqual(['a']);
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(first.entries().map(({ id }) => id)).toEqual(['b']);
    const field = host.querySelector<HTMLTextAreaElement>('textarea')!;
    field.value = 'Pending in B';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    host.querySelector<HTMLButtonElement>('.th-composer__send')!.click();
    await vi.advanceTimersByTimeAsync(10);
    const draft = createDraftStore({ origin: location.origin, storageKey: `lan:${location.origin}`, access: 'owner' }, 'work');
    const pending = draft.read().pending;
    expect(pending).toMatchObject({ text: 'Pending in B', transcript: 'b' });
    for (let i = 0; i < 2; i += 1) {
      second.refresh();
      await vi.advanceTimersByTimeAsync(10);
      expect(second.entries().map(({ id }) => id)).toEqual(['b']);
      expect(draft.read().pending).toEqual(pending);
    }
    second.teardown();
    const reloaded = mountChat(otherHost, 'work', other);
    await vi.advanceTimersByTimeAsync(10);
    expect(otherHost.querySelector('.th-feed__local-btn')?.textContent).toBe(t('chat.composer.checkRetry'));
    expect(otherHost.querySelector('.th-composer__recovery button')).toBeNull();
    expect(draft.read().pending).toEqual(pending);
    finish!();
    await vi.advanceTimersByTimeAsync(10);
    expect(draft.read().pending).toBeNull();
    expect(draft.read().recoveries).toBeUndefined();
    reloaded.teardown();
    const afterDelivery = mountChat(otherHost, 'work', other);
    await vi.advanceTimersByTimeAsync(10);
    expect(otherHost.querySelector('.th-feed__entry--local')).toBeNull();
    expect(otherHost.querySelector('.th-composer__recovery button')).toBeNull();
    afterDelivery.teardown();
    first.teardown();
  });

  it('offers only text recovery after reloading into a different transcript with an uncertain send', async () => {
    vi.useFakeTimers();
    const draft = createDraftStore({ origin: location.origin, storageKey: `lan:${location.origin}`, access: 'owner' }, 'work');
    const attempt = { key: 'from-a', text: 'Uncertain send from A', at: Date.now(), knownHumanIds: [], state: 'sending' as const, over: false, transcript: 'a' };
    expect(draft.beginAttempt(attempt)).toBe(true);
    const { transport } = fixture(() => page({ live: true, transcript: 'b', entries: [{ ...AGENT, id: 'b' }] }));
    transport.live = async () => ({ ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: { kind: 'idle' } });
    transport.act = vi.fn<Transport['act']>(async () => ({ ok: true, screen: { kind: 'idle' } }));
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    expect(host.querySelector('.th-feed__local-btn')).toBeNull();
    expect(draft.read().pending).toBeNull();
    const recover = host.querySelector<HTMLButtonElement>('.th-composer__recovery button')!;
    expect(recover).toBeTruthy();
    recover.click();
    expect(host.querySelector('textarea')?.value).toBe(attempt.text);
    expect(transport.act).not.toHaveBeenCalled();
    chat.teardown();
  });

  it.each([
    { wait: 0, lost: false },
    { wait: 9100, lost: false },
    { wait: 9100, lost: true },
  ])('retains the outcome of a send during an unresolved resume at $wait ms (lost reply $lost)', async ({ wait, lost }) => {
    vi.useFakeTimers();
    let active = 'a';
    let transcript = 'a';
    let finish: ((lost: boolean) => void) | undefined;
    const sends: string[] = [];
    const { transport } = fixture(() => page({ live: true, transcript, entries: [{ ...AGENT, id: transcript }] }));
    transport.live = async () => ({
      ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: active === 'b' ? { kind: 'idle' } : {
        kind: 'menu', menu: 'resume',
        resume: { stamp: 'aa'.repeat(32), query: '', canClear: false, entries: [{ key: '1', label: 'B', selected: true }] },
      },
    });
    transport.act = async (_session, action) => {
      if (action.kind === 'resume') active = 'b';
      if (action.kind === 'prompt') {
        sends.push(active);
        await new Promise<void>((resolve, reject) => {
          finish = (lost) => lost ? reject(new Error('Lost reply')) : resolve();
        });
      }
      return { ok: true, screen: { kind: 'idle' } };
    };
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    host.querySelector<HTMLButtonElement>('.th-resume__entry')!.click();
    await vi.advanceTimersByTimeAsync(wait + 10);
    chat.composer!.setText('Prompt for the selected conversation');
    host.querySelector<HTMLButtonElement>('.th-composer__send')!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(sends).toEqual(['b']);
    const store = createDraftStore({ origin: location.origin, storageKey: `lan:${location.origin}`, access: 'owner' }, 'work');
    const pending = store.read().pending;
    expect(pending?.text).toBe('Prompt for the selected conversation');
    expect(pending?.transcript).toBeUndefined();
    if (lost) {
      finish!(true);
      await vi.advanceTimersByTimeAsync(10);
      expect([...host.querySelectorAll('.th-feed__local-btn')].map((button) => button.textContent)).toEqual([t('chat.composer.toField')]);
    }

    transcript = 'b';
    chat.refresh();
    await vi.advanceTimersByTimeAsync(10);
    expect(chat.entries().map(({ id }) => id)).toEqual(['b']);
    if (lost) {
      expect(store.read().recoveries).toEqual([{ key: pending?.key, text: pending?.text }]);
      const recover = host.querySelector<HTMLButtonElement>('.th-composer__recovery button')!;
      expect(recover).toBeTruthy();
      recover.click();
      expect(chat.composer?.text()).toBe(pending?.text);
    } else {
      expect(store.read().pending).toEqual(pending);
      finish!(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.read().recoveries).toBeUndefined();
      expect(host.querySelector('.th-composer__recovery button')).toBeNull();
    }
    expect(store.read().pending).toBeNull();
    chat.teardown();
  });

  it.each(['no-transcript', 'legacy'])('makes an unverifiable persisted attempt recoverable as text in %s', async (caseName) => {
    vi.useFakeTimers();
    const store = createDraftStore({ origin: location.origin, storageKey: `lan:${location.origin}`, access: 'owner' }, 'work');
    const previous = { key: 'from-a', text: 'Uncertain send from A', at: Date.now(), knownHumanIds: [], state: 'sending' as const, over: false };
    expect(store.beginAttempt(caseName === 'legacy' ? previous : { ...previous, transcript: 'a' })).toBe(true);
    store.write({ text: 'Unsaved follow-up', files: [] });
    const { transport } = fixture(() => caseName === 'legacy'
      ? page({ transcript: 'b', entries: [{ ...AGENT, id: 'b' }] })
      : { ok: false, reason: 'no-transcript', detail: '' });
    transport.live = async () => ({ ok: true, agent: 'claude', tested: true, modes: [], models: [], screen: { kind: 'idle' } });
    const act = transport.act = vi.fn<Transport['act']>(async () => ({ ok: true, screen: { kind: 'idle' } }));
    const chat = mountChat(host, 'work', transport);
    await vi.advanceTimersByTimeAsync(10);
    host.querySelectorAll<HTMLButtonElement>('.th-feed__local-btn')
      .forEach((button) => { if (button.textContent === t('chat.composer.checkRetry')) button.click(); });
    await vi.advanceTimersByTimeAsync(10);
    expect(act).not.toHaveBeenCalled();
    const recover = host.querySelector<HTMLButtonElement>('.th-composer__recovery button');
    expect(recover).toBeTruthy();
    recover!.click();
    expect(chat.composer?.text()).toBe(`${previous.text}\nUnsaved follow-up`);
    expect(store.read().pending).toBeNull();
    expect(host.querySelector('.th-composer__recovery button')).toBeNull();
    expect(act).not.toHaveBeenCalled();

    chat.composer!.setText('Start a fresh request');
    host.querySelector<HTMLButtonElement>('.th-composer__send')!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(act.mock.calls.map(([, action]) => action)).toEqual([expect.objectContaining({ kind: 'prompt', text: 'Start a fresh request' })]);
    chat.teardown();
  });

  it('результат из подробностей действия появляется в общей панели',async()=>{
    const {transport}=fixture(()=>page({entries:[{...TOOL,id:'asset',cursor:'asset',detail:true}]}),
      ()=>({ok:true,assets:[{kind:'resource',path:'/root/a/result.pdf'}],output:'done'}));
    const chat=mountChat(host,'work',transport);await flush();
    host.querySelector<HTMLElement>('.th-tool__head')!.click();await flush();
    host.querySelector<HTMLButtonElement>('.th-chat-results__toggle')!.click();
    expect(host.querySelector('.th-chat-results__list')?.textContent).toContain('result.pdf');
    chat.teardown();
  });

  it('места оболочки есть и названы: статус, вопрос, терминал, поле ввода; в слоте поля ввода стоит поле', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    for (const name of ['status', 'question', 'terminal', 'composer'] as const) {
      const slot = host.querySelector<HTMLElement>(`[data-slot="${name}"]`)!;
      expect(slot).not.toBeNull();
      expect(chat.slots[name]).toBe(slot);
      if (name === 'composer') expect(slot.querySelector('.th-composer')).not.toBeNull();
    }
    // порядок сверху вниз: состояние, переписка, вопрос, терминал, поле ввода
    const order = [...host.querySelector('.th-chat')!.children].map((c) => (c as HTMLElement).dataset.slot ?? c.className);
    expect(order.indexOf('status')).toBeLessThan(order.findIndex((x) => String(x).includes('th-chat__thread')));
    expect(order.indexOf('composer')).toBe(order.length - 1);
    chat.teardown();
  });

  it('переключатель вида в полосе разделов — на позиции «Чат»', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    const pressed = host.querySelector('.th-viewsw__opt[aria-pressed="true"]');
    expect(pressed?.getAttribute('data-view')).toBe('chat');
    chat.teardown();
  });

  it('поиск, прыжок и тумблер мышления работают как у ленты: ручка совпадает', async () => {
    const { transport } = fixture(() => page({ entries: [HUMAN, AGENT] }));
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(chat.entries().map((e) => e.id)).toEqual(['h', 'a']);
    expect(chat.searchSlot.querySelector('input[type="search"]')).not.toBeNull();
    // Тумблер мышления в чате — кнопка шапки переписки.
    expect(host.querySelector('.th-feed__head [data-toggle="thinking"]')).not.toBeNull();
    chat.teardown();
    expect(host.childElementCount).toBe(0);
  });
});

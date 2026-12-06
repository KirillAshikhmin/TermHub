// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCaps } from '../src/capabilities';
import { createChatRichContent } from '../src/chat-rich-content';
import { mountFeed, type FeedHandle } from '../src/feed';
import { setLang, t } from '../src/i18n';
import type { DetailResult, FeedEntry, FeedOptions, FeedPage, Transport } from '../src/transport';

const tool = (id: string, over: Partial<FeedEntry> = {}): FeedEntry => ({
  id, at: 0, kind: 'tool', tool: 'Read', text: `Read ${id}`, cursor: `1:${id}`, result: { state: 'done' }, ...over,
});
const message = (id: string, kind: 'human' | 'agent' | 'note'): FeedEntry => ({ id, at: 0, kind, text: id, cursor: `1:${id}` });
const page = (entries: FeedEntry[], over: Partial<FeedPage> = {}): FeedPage => ({
  ok: true, agent: 'claude', entries, head: 'h', tail: 'tail', bof: true, eof: true, complete: true, live: false, skipped: 0, ...over,
});

let host: HTMLElement;
let cleanups: Array<() => void>;
beforeEach(() => {
  localStorage.clear();
  setLang('ru');
  forgetCaps();
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  cleanups = [];
});
afterEach(() => {
  cleanups.reverse().forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

const flush = async (): Promise<void> => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };

async function setup(
  answer: (options: FeedOptions) => FeedPage,
  options: { chat?: boolean; rich?: boolean; detail?: (cursor: string) => DetailResult } = {},
): Promise<{ feed: FeedHandle; details: string[]; requests: FeedOptions[] }> {
  const details: string[] = [], requests: FeedOptions[] = [];
  const transport = {
    mode: 'lan', clientScope: null,
    capabilities: async () => ['feed'], list: async () => [], gradle: async () => null,
    feed: async (_session: string, opts: FeedOptions = {}) => { requests.push(opts); return answer(opts); },
    feedDetail: async (_session: string, cursor: string) => { details.push(cursor); return options.detail?.(cursor) ?? { ok: true, output: 'PASS' }; },
  } as unknown as Transport;
  const rich = options.rich ? createChatRichContent(host, 'work', transport) : undefined;
  if (rich) cleanups.push(rich.teardown);
  const feed = mountFeed(host, 'work', transport, options.chat === false ? undefined : {
    linker: { target: () => null, ready: Promise.resolve() }, rich,
  });
  cleanups.push(feed.teardown);
  await flush();
  return { feed, details, requests };
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.th-feed__entry')];
const row = (id: string): HTMLElement => rows().find((entry) => entry.dataset.cursor === `1:${id}`)!;
const groups = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.th-chat-actions')];
const summary = (group = groups()[0]!): HTMLButtonElement => group.querySelector<HTMLButtonElement>('.th-chat-actions__summary')!;
const actions = (): HTMLButtonElement => host.querySelector<HTMLButtonElement>('[data-toggle="actions"]')!;

describe('группы действий чата', () => {
  it('показывает в сводке время последнего действия с известной датой', async () => {
    const first = Date.UTC(2026, 11, 6, 3, 5), last = first + 60_000;
    await setup(() => page([tool('a', { at: first }), tool('b', { at: last }), tool('c')]));
    expect(summary().querySelector('time')!.dateTime).toBe(new Date(last).toISOString());
    summary().click();
    expect(row('a').querySelector('time')!.dateTime).toBe(new Date(first).toISOString());
    expect(row('c').querySelector('time')).toBeNull();
  });

  it('сворачивает соседние действия, сохраняя границы реплик, вопросов и вех', async () => {
    const entries = [message('human', 'human'), tool('a'), tool('b'), message('answer', 'agent'), tool('c'), tool('d'),
      tool('question', { questions: [{ text: 'Продолжить?', options: [{ label: 'Да' }] }] }),
      tool('e'), tool('f'), message('note', 'note'), tool('g'), tool('h')];
    await setup(() => page(entries));

    expect(groups()).toHaveLength(4);
    expect(rows().map((entry) => entry.dataset.cursor)).toEqual(entries.map((entry) => entry.cursor));
    expect(summary().textContent).toContain(t('chat.actions.done', { n: 2 }));
    expect(summary().getAttribute('aria-expanded')).toBe('false');
    expect(row('a').hidden).toBe(true);
    expect(row('question').hidden).toBe(false);
    expect(row('question').closest('.th-chat-actions')).toBeNull();
    expect(row('answer').closest('.th-chat-actions')).toBeNull();

    summary().click();
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(row('a').hidden).toBe(false);
    expect(row('b').hidden).toBe(false);
    expect(row('c').hidden).toBe(true);
  });

  it('сохраняет ошибки, выполняемые и остановленные строки при закрытой группе и выключенных действиях', async () => {
    await setup(() => page([
      tool('done'), tool('failed', { result: { state: 'failed', exit: 2 } }),
      tool('running', { result: { state: 'running' } }), tool('stopped', { result: { state: 'stopped' } }),
    ]));

    expect(groups()).toHaveLength(1);
    expect(summary().textContent).toContain(t('chat.actions.running', { n: 1 }));
    expect(summary().textContent).toContain(t('chat.actions.errors', { n: 1 }));
    expect(row('done').hidden).toBe(true);
    for (const id of ['failed', 'running', 'stopped']) expect(row(id).hidden).toBe(false);
    actions().click();
    expect(groups()[0]!.hidden).toBe(false);
    for (const id of ['failed', 'running', 'stopped']) expect(row(id).hidden).toBe(false);
  });

  it('оставляет карточку результата доступной и не считает её отдельным вызовом', async () => {
    await setup(() => page([
      tool('a'), tool('b'), tool('result', {
        resultEntry: true, tool: undefined, text: '', at: 123, assets: [{ kind: 'image', name: 'diagram.png', url: 'https://example.org/diagram.png' }],
      }),
    ]), { rich: true });

    expect(groups()).toHaveLength(1);
    expect(summary().textContent).toContain(t('chat.actions.done', { n: 2 }));
    expect(row('result').hidden).toBe(false);
    const card = row('result').querySelector('.th-rich-card');
    expect(card).not.toBeNull();
    expect(row('result').querySelector('.th-tool__mark')).toBeNull();
    expect(row('result').querySelectorAll('time')).toHaveLength(1);
    expect(card!.closest('[hidden]')).toBeNull();
    actions().click();
    expect(summary().hidden).toBe(true);
    expect(card!.closest('[hidden]')).toBeNull();
    actions().click();
    expect(summary().hidden).toBe(false);
  });

  it('append и prepend продолжают открытую группу без пересоздания записей и загруженных подробностей', async () => {
    const { feed, details } = await setup((opts) => opts.before
      ? page([tool('older')], { head: 'older', bof: true })
      : opts.after ? page([tool('newer')], { tail: 'newer' })
        : page([tool('a', { detail: true }), tool('b')], { bof: false }));
    expect(groups()).toHaveLength(1);
    const group = groups()[0]!, original = row('a'), button = summary();
    button.click();
    original.querySelector<HTMLElement>('.th-tool__head')!.click();
    await flush();
    const panel = original.querySelector('.th-tool__panel');
    expect(panel!.textContent).toContain('PASS');
    const focused = original.querySelector<HTMLElement>('.th-tool__head')!;
    focused.focus();

    feed.refresh();
    await flush();
    await feed.loadOlder();
    expect(groups()).toEqual([group]);
    expect(summary()).toBe(button);
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(row('a')).toBe(original);
    expect(row('a').querySelector('.th-tool__panel')).toBe(panel);
    expect(details).toEqual(['1:a']);
    expect(rows().map((entry) => entry.dataset.cursor)).toEqual(['1:older', '1:a', '1:b', '1:newer']);
    expect(row('older').hidden).toBe(false);
    expect(row('newer').hidden).toBe(false);
    expect(document.activeElement).toBe(focused);
  });

  it('prepend учитывает конечную высоту свёрнутых групп и сохраняет позицию чтения', async () => {
    const { feed } = await setup((opts) => opts.before
      ? page([tool('old-a'), tool('old-b'), message('boundary', 'agent')], { head: 'old' })
      : page([tool('a'), tool('b')], { bof: false }));
    const list = host.querySelector<HTMLElement>('.th-feed__list')!;
    Object.defineProperty(list, 'scrollHeight', { configurable: true, get: () => {
      const visibleRows = rows().filter((entry) => !entry.hidden).length;
      return 1000 + visibleRows * 20 + groups().filter((group) => !group.hidden).length * 30;
    } });
    list.scrollTop = 400;
    const before = list.scrollHeight;
    await feed.loadOlder();
    expect(list.scrollTop - 400).toBe(list.scrollHeight - before);
    expect(list.scrollTop).toBe(450);
    expect(groups()).toHaveLength(2);
  });

  it('append не раскрывает свёрнутую группу и не меняет её DOM', async () => {
    const { feed } = await setup((opts) => opts.after ? page([tool('c')], { tail: 'c' }) : page([tool('a'), tool('b')]));
    expect(groups()).toHaveLength(1);
    const group = groups()[0]!, a = row('a');
    feed.refresh();
    await flush();
    expect(groups()[0]).toBe(group);
    expect(row('a')).toBe(a);
    expect(summary().getAttribute('aria-expanded')).toBe('false');
    expect(row('c').hidden).toBe(true);
    expect(summary().textContent).toContain(t('chat.actions.done', { n: 3 }));
  });

  it('превращение одиночного раскрытого действия в группу сохраняет его фокус и подробности', async () => {
    const { feed, details } = await setup((opts) => opts.after ? page([tool('b')], { tail: 'b' })
      : page([tool('a', { detail: true })]));
    const original = row('a'), head = original.querySelector<HTMLElement>('.th-tool__head')!;
    head.focus();
    head.click();
    await flush();
    const panel = original.querySelector('.th-tool__panel');
    feed.refresh();
    await flush();
    expect(groups()).toHaveLength(1);
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(row('a').closest('[hidden]')).toBeNull();
    expect(row('a')).toBe(original);
    expect(row('a').querySelector('.th-tool__panel')).toBe(panel);
    expect(document.activeElement).toBe(head);
    expect(details).toEqual(['1:a']);
  });

  it('поиск раскрывает родительскую группу до подсветки и прокрутки', async () => {
    const { feed, requests } = await setup(() => page([tool('a'), tool('needle'), tool('b')]));
    await feed.jumpTo('1:needle');
    expect(requests.at(-1)).toMatchObject({ around: '1:needle' });
    expect(groups()).toHaveLength(1);
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(row('needle').hidden).toBe(false);
    expect(row('needle').classList.contains('is-hit')).toBe(true);
    expect(row('needle').closest('[hidden]')).toBeNull();
  });

  it('переход по курсору временно открывает скрытую фильтром запись без смены фильтра', async () => {
    localStorage.setItem('termhub.feedHideActions', '1');
    const { feed } = await setup(() => page([tool('a'), tool('needle'), tool('b')]));
    expect(groups()).toHaveLength(1);
    expect(groups()[0]!.hidden).toBe(true);
    await feed.jumpTo('1:needle');
    expect(actions().getAttribute('aria-pressed')).toBe('false');
    expect(row('needle').closest('[hidden]')).toBeNull();
    expect(row('a').hidden).toBe(true);
    actions().click();
    expect(row('a').hidden).toBe(false);
    actions().click();
    expect(row('needle').hidden).toBe(true);
  });

  it('фильтр оставляет переход поиска к заметной ошибке доступным', async () => {
    localStorage.setItem('termhub.feedHideActions', '1');
    await setup(() => page([tool('ordinary'), tool('failed', { text: 'Read needle', result: { state: 'failed' } })]));
    const query = host.querySelector<HTMLInputElement>('.th-feed__query')!;
    query.value = 'needle';
    query.dispatchEvent(new Event('input'));
    const hit = host.querySelector<HTMLButtonElement>('.th-feed__hit')!;
    expect(hit).not.toBeNull();
    expect(hit.disabled).toBe(false);
    hit.click();
    await flush();
    expect(row('failed').closest('[hidden]')).toBeNull();
  });

  it('тихая перепроверка меняет сводку и не прячет полученную ошибку', async () => {
    const { feed, details } = await setup((opts) => opts.after
      ? page([], { tail: 'result' }) : page([tool('done'), tool('running', { detail: true, result: { state: 'running' } })]),
    { detail: () => ({ ok: true, output: 'bad input', result: { state: 'failed', exit: 2 } }) });
    expect(groups()).toHaveLength(1);
    actions().click();
    feed.refresh();
    await flush();
    expect(details).toEqual(['1:running']);
    expect(summary().textContent).toContain(t('chat.actions.errors', { n: 1 }));
    expect(summary().textContent).not.toContain(t('chat.actions.running', { n: 1 }));
    expect(row('running').hidden).toBe(false);
    expect(row('running').querySelector('.th-tool__mark.is-failed')).not.toBeNull();
  });

  it('завершённое фоновое действие сразу исчезает из закрытой группы со сводкой без running', async () => {
    const { feed } = await setup((opts) => opts.after ? page([], { tail: 'result' })
      : page([tool('done'), tool('running', { detail: true, result: { state: 'running' } })]),
    { detail: () => ({ ok: true, output: 'PASS', result: { state: 'done' } }) });
    expect(row('running').hidden).toBe(false);
    feed.refresh();
    await flush();
    expect(row('running').hidden).toBe(true);
    expect(summary().querySelector('.th-chat-actions__label')?.textContent).toBe('Выполнено действий: 2');
    expect(summary().getAttribute('aria-expanded')).toBe('false');
  });

  it('карточка из подробностей видна вне закрытой панели и не дублируется при повторной проверке', async () => {
    let count = 0;
    const { feed } = await setup((opts) => opts.after ? page([], { tail: `result-${count}` })
      : page([tool('done'), tool('running', { detail: true, result: { state: 'running' } })]), {
      rich: true,
      detail: () => ({ ok: true, pending: ++count === 1,
        assets: [{ kind: 'image', name: 'diagram.png', url: 'https://example.org/diagram.png' }],
        result: { state: 'done' } }),
    });
    actions().click();
    feed.refresh();
    await flush();
    const card = row('running').querySelector<HTMLElement>('.th-rich-card')!;
    expect(card).not.toBeNull();
    expect(card.closest('[hidden]')).toBeNull();
    expect(row('running').querySelector<HTMLElement>('.th-tool__panel')!.hidden).toBe(true);
    feed.refresh();
    await flush();
    expect(row('running').querySelectorAll('.th-rich-card')).toHaveLength(1);
    expect(row('running').querySelector('.th-rich-card')).toBe(card);
    expect(card.closest('[hidden]')).toBeNull();
  });

  it('обычная лента и одиночное действие сохраняют прежнее раскрытие', async () => {
    await setup(() => page([tool('a'), tool('b')]), { chat: false });
    expect(groups()).toHaveLength(0);
    expect(rows().every((entry) => !entry.hidden)).toBe(true);
    cleanups.pop()!();
    await setup(() => page([tool('single', { detail: true })]));
    expect(groups()).toHaveLength(0);
    expect(row('single').hidden).toBe(false);
    row('single').querySelector<HTMLElement>('.th-tool__head')!.click();
    await flush();
    expect(row('single').querySelector('.th-tool__output')!.textContent).toBe('PASS');
  });
});

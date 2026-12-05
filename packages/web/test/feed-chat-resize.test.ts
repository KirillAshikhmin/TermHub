// @vitest-environment happy-dom
// Размер области и сообщений меняется после первого показа: конец остаётся
// на экране, но ручное чтение истории не превращается в автопрокрутку.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCaps } from '../src/capabilities';
import { mountFeed, type FeedHandle } from '../src/feed';
import type { FeedOptions, FeedResult, Transport } from '../src/transport';

let fire: () => void = () => {};
let cleanup: () => void = () => {};
let feed: FeedHandle;
const transport = {
  mode: 'lan',
  clientScope: null,
  capabilities: async () => ['feed'],
  gradle: async () => null,
  list: async () => [],
  feed: async (_s: string, _o: FeedOptions = {}): Promise<FeedResult> => ({
    ok: true, agent: 'claude', entries: [], head: 'h', tail: 't', bof: true, eof: true, complete: true, live: false, skipped: 0,
  }),
} as unknown as Transport;

beforeEach(() => {
  forgetCaps();
  document.body.replaceChildren();
  fire = () => {};
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    constructor(cb: () => void) {
      fire = cb;
    }
    observe(): void {}
    disconnect(): void {}
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function mount(chat: boolean, hidden = false, source = transport, heightOf?: (list: HTMLElement) => number): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  feed = mountFeed(host, 'work', source, chat ? ({ linker: { ready: Promise.resolve(), roots: () => [] } } as never) : undefined);
  cleanup = feed.teardown;
  const l = host.querySelector('.th-feed__list') as HTMLElement;
  Object.defineProperty(l, 'scrollHeight', { get: () => heightOf ? heightOf(l) : 1000, configurable: true });
  setHeight(l, hidden ? 0 : 500);
  await new Promise((r) => setTimeout(r, 0));
  return l;
}
const setHeight = (l: HTMLElement, h: number): void => {
  Object.defineProperty(l, 'clientHeight', { value: h, configurable: true });
};

describe('прокрутка при изменении размеров чата', () => {
  it('прокрученная к низу переписка остаётся у низа после сжатия области', async () => {
    const l = await mount(true);
    setHeight(l, 500);
    l.scrollTop = 500; // у самого низа
    fire(); // первое срабатывание запоминает высоту
    setHeight(l, 400); // поле выросло
    fire();
    expect(l.scrollTop).toBe(1000);
  });

  it('читающий выше не сдвигается', async () => {
    const l = await mount(true);
    setHeight(l, 500);
    l.scrollTop = 100;
    fire();
    setHeight(l, 400);
    fire();
    expect(l.scrollTop).toBe(100);
  });

  it('возврат высоты после отправки держит низ', async () => {
    const l = await mount(true);
    setHeight(l, 400);
    l.scrollTop = 600;
    fire();
    setHeight(l, 500);
    fire();
    expect(l.scrollTop).toBe(1000);
  });

  it('догрузившийся виджет оставляет последнее сообщение на экране', async () => {
    const l = await mount(true);
    setHeight(l, 500);
    l.scrollTop = 500;
    fire();
    Object.defineProperty(l, 'scrollHeight', { value: 1800, configurable: true });
    fire();
    expect(l.scrollTop).toBe(1800);
  });

  it('догрузка изображения не уводит читающего историю к концу', async () => {
    const l = await mount(true);
    setHeight(l, 500);
    l.scrollTop = 500;
    fire();
    l.scrollTop = 250;
    l.dispatchEvent(new Event('scroll'));
    Object.defineProperty(l, 'scrollHeight', { value: 1800, configurable: true });
    fire();
    expect(l.scrollTop).toBe(250);
  });

  it('скрытие чата не сбрасывает прокрутку; возврат догоняет выросшие сообщения', async () => {
    const l = await mount(true);
    setHeight(l, 500);
    l.scrollTop = 500;
    fire();
    setHeight(l, 0);
    Object.defineProperty(l, 'scrollHeight', { value: 0, configurable: true });
    fire();
    expect(l.scrollTop).toBe(500);
    setHeight(l, 500);
    Object.defineProperty(l, 'scrollHeight', { value: 1800, configurable: true });
    fire();
    expect(l.scrollTop).toBe(1800);
  });

  it('хвост, загруженный в скрытый чат, прокручивается после показа', async () => {
    const l = await mount(true, true);
    fire();
    expect(l.scrollTop).toBe(0);
    setHeight(l, 500);
    fire();
    expect(l.scrollTop).toBe(1000);
  });

  it('добавление старой страницы сохраняет место чтения после ResizeObserver', async () => {
    const source = {
      ...transport,
      feed: async (_s: string, opts: FeedOptions = {}): Promise<FeedResult> => ({
        ok: true, agent: 'claude',
        entries: [{ id: opts.before ? 'older' : 'latest', kind: 'agent', text: 'message', at: 1 }],
        head: opts.before ? 'start' : 'h', tail: 't', bof: !!opts.before,
        eof: true, complete: true, live: false, skipped: 0,
      }),
    } as Transport;
    const l = await mount(true, false, source);
    Object.defineProperty(l, 'scrollHeight', {
      get: () => l.querySelectorAll('.th-feed__entry').length * 1000, configurable: true,
    });
    l.scrollTop = 250;
    fire();
    await feed.loadOlder();
    expect(l.scrollTop).toBe(1250);
    fire();
    expect(l.scrollTop).toBe(1250);
  });

  it('fills the first short page through hidden entries without a scroll event, then stops at overflow', async () => {
    const before: string[] = [];
    const source = {
      ...transport,
      feed: async (_s: string, opts: FeedOptions = {}): Promise<FeedResult> => {
        if (opts.before) before.push(opts.before);
        const first = !opts.before;
        const older = opts.before === 'middle';
        return { ok: true, agent: 'codex', entries: [{ id: opts.before || 'latest', at: 1,
          kind: older ? 'agent' : 'thinking', text: 'message' }], head: first ? 'new' : older ? 'old' : 'middle',
          tail: 'end', bof: false, eof: true, complete: true, live: false, skipped: 0 };
      },
    } as Transport;
    await mount(true, false, source, l => l.querySelector('.th-feed__entry--agent') ? 750 : 500);
    expect(before).toEqual(['new', 'middle']);
    fire();
    await new Promise(r => setTimeout(r, 0));
    expect(before).toEqual(['new', 'middle']);
  });

  it('starts on reveal and stops at the beginning even if the whole history still fits', async () => {
    const before: string[] = [];
    const source = {
      ...transport,
      feed: async (_s: string, opts: FeedOptions = {}): Promise<FeedResult> => {
        if (opts.before) before.push(opts.before);
        return { ok: true, agent: 'codex', entries: [], head: opts.before ? 'start' : 'short',
          tail: 'end', bof: Boolean(opts.before), eof: true, complete: true, live: false, skipped: 0 };
      },
    } as Transport;
    const l = await mount(true, true, source, () => 500);
    expect(before).toEqual([]);
    setHeight(l, 500);
    fire(); fire();
    await new Promise(r => setTimeout(r, 0));
    expect(before).toEqual(['short']);
  });

  it('fills again when hiding reasoning removes the scrollbar', async () => {
    const before: string[] = [];
    const source = {
      ...transport,
      feed: async (_s: string, opts: FeedOptions = {}): Promise<FeedResult> => {
        if (opts.before) before.push(opts.before);
        return { ok: true, agent: 'codex', entries: [{ id: opts.before || 'latest', at: 1,
          kind: opts.before ? 'agent' : 'thinking', text: 'message' }], head: opts.before ? 'start' : 'short',
          tail: 'end', bof: Boolean(opts.before), eof: true, complete: true, live: false, skipped: 0 };
      },
    } as Transport;
    localStorage.setItem('termhub.feedThinking', '1');
    await mount(true, false, source, l => l.querySelector('[data-kind="thinking"]:not([hidden])') ? 750 : 500);
    expect(before).toEqual([]);
    document.querySelector<HTMLButtonElement>('[data-toggle="thinking"]')!.click();
    await new Promise(r => setTimeout(r, 0));
    expect(before).toEqual(['short']);
  });

  it('does not spin on an unchanged cursor despite repeated resize notifications', async () => {
    let calls = 0;
    const source = {
      ...transport,
      feed: async (_s: string, opts: FeedOptions = {}): Promise<FeedResult> => {
        if (opts.before) calls++;
        return { ok: true, agent: 'codex', entries: [], head: 'same', tail: 'end',
          bof: false, eof: true, complete: true, live: false, skipped: 0 };
      },
    } as Transport;
    await mount(true, false, source, () => 500);
    fire(); fire();
    await new Promise(r => setTimeout(r, 0));
    expect(calls).toBe(1);
  });

  it('лента без чата прокрутку не трогает', async () => {
    const l = await mount(false);
    setHeight(l, 500);
    l.scrollTop = 500;
    fire();
    setHeight(l, 400);
    fire();
    expect(l.scrollTop).toBe(500);
  });
});

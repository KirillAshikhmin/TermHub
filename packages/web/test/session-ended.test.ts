// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveResult } from '@termhub/protocol/chat';
import type { FeedResult } from '../src/api';
import { forgetCaps } from '../src/capabilities';
import { mountChat } from '../src/chat';
import { setLang } from '../src/i18n';
import { termHash } from '../src/routes';
import { mountTerminal } from '../src/term';
import { dismissOverlays } from '../src/ui';
import { FakeTerminal, stubLayout, stubResizeObserver, termTransport } from './term-harness';

vi.mock('@xterm/xterm', async () => ({ Terminal: (await import('./term-harness')).FakeTerminal }));

const ended = { ok: false as const, reason: 'session-ended' as const, detail: 'session work has ended' };
const idle: LiveResult = { ok: true, agent: 'claude', tested: true, screen: { kind: 'idle' }, modes: [], models: [] };
const page: FeedResult = { ok: true, agent: 'claude', entries: [], head: 'h', tail: 't', bof: true, eof: true, complete: true, live: true, skipped: 0 };
const session = (name: string) => ({ name, command: 'claude', path: '/r', title: '' });
const cleanups: Array<() => void> = [];
const root = (): HTMLElement => { const el = document.createElement('div'); document.body.append(el); return el; };
const dialog = (): HTMLElement | null => document.querySelector('.th-overlay:not([data-closing]) [role="alertdialog"]');
const tick = () => vi.advanceTimersByTimeAsync(10);

function fixture() {
  const base = termTransport();
  const list = vi.fn(async () => [session('work'), session('next')]);
  const live = vi.fn(async (): Promise<LiveResult> => idle);
  const feed = vi.fn(async (): Promise<FeedResult> => page);
  const act = vi.fn(async () => ended);
  Object.assign(base.transport, { list, live, feed, act, capabilities: async () => ['feed', 'chat'] });
  return { ...base, list, live, feed, act };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  forgetCaps();
  setLang('ru');
  document.body.replaceChildren();
  history.replaceState(null, '', termHash('work'));
  stubResizeObserver();
  stubLayout();
  FakeTerminal.instances.length = 0;
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  dismissOverlays();
  vi.useRealTimers();
});

describe('штатное завершение сессии', () => {
  it.each(['Escape', 'backdrop'] as const)('%s не оставляет закрытую сессию без кнопки ОК', async (dismiss) => {
    const f = fixture();
    const term = mountTerminal(root(), 'work', f.transport);
    cleanups.push(term.teardown);
    await tick();
    const historyLength = history.length;
    f.opened[0].opts.onEnd({ kind: 'ended' });
    if (dismiss === 'Escape') document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    else document.querySelector('.th-overlay')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await tick();
    expect(dialog()).not.toBeNull();
    // Back браузера должен уходить с экрана, а не снимать только уведомление.
    expect(history.length).toBe(historyLength);
    dialog()!.querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(location.hash).toBe(termHash('next'));
  });

  it.each(['feed', 'live', 'act'] as const)('чат: %s показывает имя и ОК ведёт в актуальную живую сессию', async (source) => {
    const f = fixture();
    const chat = mountChat(root(), 'work', f.transport);
    cleanups.push(chat.teardown);
    await tick();
    if (source === 'feed') { f.feed.mockResolvedValue(ended); chat.feed.refresh(); }
    if (source === 'live') { f.live.mockResolvedValue(ended); await chat.live.refresh(); }
    if (source === 'act') await chat.live.act({ kind: 'prompt', text: '/exit' });
    await tick();
    expect(dialog()?.textContent).toContain('Сессия «work» завершена');
    expect(document.body.textContent).not.toContain('Не удалось посмотреть');
    expect(chat.slots.composer.querySelector('textarea')?.disabled).toBe(true);
    // Сосед успел закрыться: выбор должен опираться на список в момент ОК.
    f.list.mockResolvedValue([session('work'), session('other')]);
    dialog()!.querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(location.hash).toBe(termHash('other'));
    expect(dialog()).toBeNull();
  });

  it('терминал: последняя сессия → ОК → главная', async () => {
    const f = fixture();
    const term = mountTerminal(root(), 'work', f.transport);
    cleanups.push(term.teardown);
    await tick();
    f.opened[0].opts.onEnd({ kind: 'ended' });
    expect(dialog()?.textContent).toContain('Сессия «work» завершена');
    f.list.mockResolvedValue([]);
    dialog()!.querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(location.hash).toBe('#/');
  });

  it('/exit из поля ввода не помечается ошибкой отправки', async () => {
    const f = fixture();
    const chat = mountChat(root(), 'work', f.transport);
    cleanups.push(chat.teardown);
    await tick();
    chat.composer!.setText('/exit');
    chat.slots.composer.querySelector<HTMLButtonElement>('.th-composer__send')!.click();
    await tick();
    expect(f.act).toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(document.body.textContent).not.toContain('session work has ended');
    expect(chat.el.querySelector('.th-feed__entry--local[data-state="failed"]')).toBeNull();
  });

  it.each(['reject', 'timeout'] as const)('ОК при недоступном списке (%s) возвращает на главную', async (failure) => {
    const f = fixture();
    const term = mountTerminal(root(), 'work', f.transport);
    cleanups.push(term.teardown);
    await tick();
    f.opened[0].opts.onEnd({ kind: 'ended' });
    if (failure === 'reject') f.list.mockRejectedValue(new Error('offline'));
    else f.list.mockReturnValue(new Promise(() => {}));
    dialog()!.querySelector<HTMLButtonElement>('button')!.click();
    await vi.advanceTimersByTimeAsync(3100);
    expect(location.hash).toBe('#/');
  });

  it('сигналы чата и терминала объединяются; новые запросы и ввод прекращаются', async () => {
    const f = fixture();
    const chat = mountChat(root(), 'work', f.transport);
    const term = mountTerminal(root(), 'work', f.transport);
    cleanups.push(chat.teardown, term.teardown);
    await tick();
    f.live.mockResolvedValue(ended);
    f.feed.mockResolvedValue(ended);
    await chat.live.refresh();
    chat.feed.refresh();
    f.opened[0].opts.onEnd({ kind: 'ended' });
    await tick();
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    const calls = [f.live.mock.calls.length, f.feed.mock.calls.length, f.act.mock.calls.length];
    await vi.advanceTimersByTimeAsync(6000);
    expect(await chat.live.act({ kind: 'prompt', text: 'hello' })).toMatchObject(ended);
    expect([f.live.mock.calls.length, f.feed.mock.calls.length, f.act.mock.calls.length]).toEqual(calls);
  });

  it.each(['no-agent', 'network'] as const)('%s не считается завершением tmux-сессии', async (reason) => {
    const f = fixture();
    if (reason === 'network') { f.live.mockRejectedValue(new Error('offline')); f.feed.mockRejectedValue(new Error('offline')); }
    else { f.live.mockResolvedValue({ ok: false, reason, detail: 'shell remains' }); f.feed.mockResolvedValue({ ok: false, reason, detail: '' }); }
    const chat = mountChat(root(), 'work', f.transport);
    cleanups.push(chat.teardown);
    await tick();
    expect(dialog()).toBeNull();
  });

  it('настоящая ошибка терминала сохраняет сообщение об ошибке', async () => {
    const f = fixture();
    const term = mountTerminal(root(), 'work', f.transport);
    cleanups.push(term.teardown);
    f.opened[0].opts.onEnd({ kind: 'error', message: 'forkpty failed' });
    expect(document.body.textContent).toContain('Ошибка сессии: forkpty failed');
    expect(dialog()).toBeNull();
  });

  it('ответ списка после ухода с экрана не меняет маршрут', async () => {
    const f = fixture();
    const term = mountTerminal(root(), 'work', f.transport);
    await tick();
    f.opened[0].opts.onEnd({ kind: 'ended' });
    let reply!: (rows: ReturnType<typeof session>[]) => void;
    f.list.mockReturnValue(new Promise((resolve) => { reply = resolve; }));
    dialog()!.querySelector<HTMLButtonElement>('button')!.click();
    term.teardown();
    location.hash = '#/settings';
    reply([session('next')]);
    await tick();
    expect(location.hash).toBe('#/settings');
    expect(dialog()).toBeNull();
  });
});

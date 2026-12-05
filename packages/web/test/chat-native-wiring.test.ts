// @vitest-environment happy-dom
import type { ActResult, ChatAction, LiveState, ScreenState } from '@termhub/protocol/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCaps } from '../src/capabilities';
import { mountChat } from '../src/chat';
import { createDraftStore } from '../src/draft-store';
import { setLang } from '../src/i18n';
import type { FeedOptions, FeedPage, Transport } from '../src/transport';

vi.mock('../src/term', () => ({ mountTerminal: () => ({ focus() {}, teardown() {} }) }));

const idle: ScreenState = { kind: 'idle' };
const menu: ScreenState = { kind: 'menu', menu: 'model', native: {
  stamp: 'model-stamp', id: 'model', command: 'model', title: 'Select model', entries: [],
  controls: [{ id: 'cancel', label: 'Cancel' }],
} };
const live = (screen = idle): LiveState => ({
  ok: true, agent: 'claude', tested: true, screen, modes: [], models: [], nativeCommands: ['model', 'new'],
});
const page = (transcript: string, text: string): FeedPage => ({
  ok: true, agent: 'claude', transcript, entries: [{ id: transcript, kind: 'agent', text, at: 1, cursor: '1:0' }],
  head: '1:0', tail: '1:0', bof: true, eof: true, complete: true, live: true, skipped: 0,
});
let host: HTMLElement;
let chat: ReturnType<typeof mountChat> | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  setLang('en');
  forgetCaps();
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => { chat?.teardown(); chat = undefined; vi.useRealTimers(); });
const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(10); };

describe('native command conversation lifecycle', () => {
  it('keeps the draft and pending attempt for model changes, then resets feed and detaches pending on historyChanged', async () => {
    let screen = idle;
    let currentPage = page('prior', 'Old conversation');
    const acts: ChatAction[] = [];
    const feeds: FeedOptions[] = [];
    const transport = {
      mode: 'lan', clientScope: null,
      capabilities: async () => ['feed', 'chat'], gradle: async () => null,
      list: async () => [{ name: 'work', command: 'claude', path: '/project', title: '' }], dirs: async () => [],
      commands: async () => ({ ok: true, commands: [], verified: true }),
      live: async () => live(screen),
      feed: async (_session: string, options: FeedOptions = {}) => {
        if (options.usage) return { ok: false, reason: 'unavailable', detail: '' };
        feeds.push(options);
        return currentPage;
      },
      act: async (_session: string, action: ChatAction): Promise<ActResult> => {
        acts.push(action);
        if (action.kind === 'prompt') throw new Error('Reply lost');
        if (action.kind === 'command' && action.command === 'model') screen = menu;
        if (action.kind === 'native') screen = idle;
        if (action.kind === 'command' && action.command === 'new') {
          screen = idle;
          currentPage = page('new', 'New conversation');
          return { ok: true, screen, historyChanged: true };
        }
        return { ok: true, screen };
      },
    } as unknown as Transport;
    chat = mountChat(host, 'work', transport);
    await flush();
    chat.composer!.setText('Uncertain prior request');
    const send = host.querySelector<HTMLButtonElement>('.th-composer__send')!;
    send.click();
    await flush();
    const drafts = createDraftStore({ origin: location.origin, storageKey: `lan:${location.origin}`, access: 'owner' }, 'work');
    const pending = drafts.read().pending;
    expect(pending?.text).toBe('Uncertain prior request');
    chat.composer!.setText('Draft stays here');
    await chat.live.refresh();
    const beforeModel = feeds.length;
    host.querySelector<HTMLButtonElement>('.th-live__model')!.click();
    await flush();
    expect(chat.composer!.text()).toBe('Draft stays here');
    expect(drafts.read().pending).toEqual(pending);
    expect(send.disabled).toBe(true);
    expect(feeds.slice(beforeModel).every((request) => request.after !== undefined)).toBe(true);
    host.querySelector<HTMLButtonElement>('[data-control="cancel"]')!.click();
    await flush();
    expect(send.disabled).toBe(false);
    const beforeNew = feeds.length;
    const launcher = host.querySelector<HTMLSelectElement>('.th-live__commands')!;
    launcher.value = 'new';
    launcher.dispatchEvent(new Event('change'));
    await flush();
    expect(feeds.slice(beforeNew).some((request) => request.after === undefined && request.before === undefined)).toBe(true);
    expect(host.querySelector('.th-feed__items')?.textContent).toContain('New conversation');
    expect(host.querySelector('.th-feed__entry--local')).toBeNull();
    expect(chat.composer!.text()).toBe('Draft stays here');
    expect(drafts.read().pending).toBeNull();
    expect(drafts.read().recoveries).toEqual([{ key: pending!.key, text: 'Uncertain prior request' }]);
    expect(acts.filter((action) => action.kind === 'prompt')).toHaveLength(1);
  });
});

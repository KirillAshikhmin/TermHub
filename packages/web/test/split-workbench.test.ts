// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountSplit } from '../src/split';
import { forgetCaps } from '../src/capabilities';
import { setLang } from '../src/i18n';
import { FakeTerminal, stubLayout, stubResizeObserver, termTransport } from './term-harness';
import type { Transport } from '../src/transport';
import { noteOverlayClosed } from '../src/overlay-events';

vi.mock('@xterm/xterm', async () => ({ Terminal: (await import('./term-harness')).FakeTerminal }));
let root: HTMLElement;
let stop: (() => void) | undefined;
beforeEach(() => {
  localStorage.clear(); setLang('en'); forgetCaps();
  FakeTerminal.instances.length = 0; stubResizeObserver(); stubLayout();
  document.body.replaceChildren(); root = document.createElement('div'); document.body.append(root);
  location.hash = '#/split/chat/files/repo/term';
});
afterEach(() => { stop?.(); stop = undefined; });
function fixture() {
  const harness = termTransport();
  Object.assign(harness.transport, {
    capabilities: async () => ['feed', 'chat'],
    list: async () => ['chat', 'files', 'repo', 'term'].map((name) => ({ name, command: name === 'chat' ? 'claude' : 'zsh', path: '/root/app', title: '', activityTs: 0, attached: 0, bell: false })),
    dirs: async () => [{ root: '/root', dirs: ['app'] }],
    filesList: async () => [],
    feed: async () => ({ ok: true, agent: 'claude', entries: [{ id: 'hello', kind: 'agent', at: 1, text: 'Saved conversation' }], head: 'h', tail: 't', bof: true, eof: true, complete: true, live: false, skipped: 0 }),
    live: async () => ({ ok: false, reason: 'no-agent', detail: 'No running agent' }),
    repo: async () => { throw new Error('not a repo'); },
    commands: async () => ({ ok: false, reason: 'unsupported', detail: 'none' }),
  } as Partial<Transport>);
  return harness;
}
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
describe('restored split views', () => {
  it('does not let inactive chat panes steal focus when an overlay closes', async () => {
    const { transport } = fixture();
    transport.list = async () => ['chat', 'chat2', 'files'].map((name) => ({ name, command: 'claude', path: '/root/app', title: '', activityTs: 0, attached: 0, bell: false }));
    transport.live = async () => ({ ok: true, agent: 'claude', tested: true, screen: { kind: 'idle' }, modes: [], models: [] });
    stop = mountSplit(root, ['chat', 'chat2', 'files'], transport, { views: { chat: 'chat', chat2: 'chat', files: 'files' }, active: 'files' });
    await settle();
    const focused = root.querySelector<HTMLElement>('[data-session="files"] .th-split__body')!;
    focused.focus(); noteOverlayClosed(); await settle();
    expect(document.activeElement).toBe(focused);
  });
  it('mounts real chat/files/repo panes and opens a terminal channel only for its terminal pane', async () => {
    const { transport, opened } = fixture();
    stop = mountSplit(root, ['chat', 'files', 'repo', 'term'], transport, { views: { chat: 'chat', files: 'files', repo: 'repo', term: 'term' }, active: 'files' });
    await settle();
    const panes = [...root.querySelectorAll<HTMLElement>('.th-split__pane')];
    expect(panes.map((p) => p.dataset.session)).toEqual(['chat', 'files', 'repo', 'term']);
    expect(panes[0].querySelector('.th-chat')).not.toBeNull();
    expect(panes[0].textContent).toContain('Saved conversation');
    expect(panes[1].querySelector('.th-files__list')).not.toBeNull();
    expect(panes[2].querySelector('.th-repo__content')).not.toBeNull();
    expect(opened.map((o) => o.session)).toEqual(['term']);
    expect(document.activeElement).toBe(panes[1].querySelector('.th-split__body'));
    expect(document.title).toBe('TermHub — chat · files · repo · term');
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit1', ctrlKey: true, altKey: true, bubbles: true }));
    expect(location.hash).toBe('#/split/chat/files/repo/term');
    stop(); stop = undefined;
    expect(opened.every((o) => o.closed)).toBe(true);
  });
  it('opens a pane full-screen in its saved view and preserves the remaining view when closing a two-pane split', async () => {
    const { transport } = fixture();
    stop = mountSplit(root, ['chat', 'repo'], transport, { views: { chat: 'chat', repo: 'repo' }, active: 'chat' });
    await settle();
    root.querySelector<HTMLButtonElement>('.th-split__head .th-iconbtn')!.click();
    expect(location.hash).toBe('#/sfeed/chat');
    root.querySelectorAll<HTMLButtonElement>('.th-split__head .th-iconbtn')[1].click();
    expect(location.hash).toBe('#/srepo/repo/');
  });
});

it('передаёт автосохранению активную панель и её реальный вид при переключении фокуса', async () => {
  const { transport } = fixture(); const onSelection = vi.fn();
  stop = mountSplit(root, ['chat','files'], transport, { views: { chat:'chat', files:'files' }, active:'files', onSelection });
  await settle();
  expect(onSelection).toHaveBeenLastCalledWith({active:'files',panes:['chat','files'],views:{chat:'chat',files:'files'}});
  root.querySelector('[data-session="chat"]')!.dispatchEvent(new Event('pointerdown',{bubbles:true}));
  expect(onSelection).toHaveBeenLastCalledWith({active:'chat',panes:['chat','files'],views:{chat:'chat',files:'files'}});
});

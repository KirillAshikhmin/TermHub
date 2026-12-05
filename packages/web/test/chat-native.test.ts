// @vitest-environment happy-dom
import type { NativeAction, ScreenNative } from '@termhub/protocol/chat';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mountNative } from '../src/chat-native';
import { setLang } from '../src/i18n';

const MENU: ScreenNative = {
  stamp: 'menu-1', id: 'permissions', command: 'permissions', title: 'Permission <mode>',
  body: 'Warning: access outside the workspace\n<script>unsafe()</script>',
  entries: [
    { key: '1', label: 'Default', hint: 'Ask before edits', selected: true },
    { key: '2', label: 'Full access', hint: '<b>No confirmation</b>' },
  ],
  controls: [{ id: 'apply', label: 'Apply full access', dangerous: true }, { id: 'cancel', label: 'Cancel' }],
  canMove: true,
};

let host: HTMLElement;
let actions: NativeAction[];
let card: ReturnType<typeof mountNative>;
let dismissed: number;
const find = <T extends HTMLElement = HTMLElement>(selector: string): T => host.querySelector<T>(selector)!;
beforeEach(() => {
  setLang('en');
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  actions = [];
  dismissed = 0;
  card = mountNative(host, (action) => actions.push(action), () => { dismissed += 1; });
});
afterEach(() => card.teardown());

describe('native card', () => {
  it('renders CLI text safely and focuses an entry without confirming it', () => {
    card.update(MENU, false);
    expect(host.textContent).toContain('Permission <mode>');
    expect(host.textContent).toContain('<script>unsafe()</script>');
    expect(host.querySelector('script, b')).toBeNull();
    expect(find('[data-key="1"]').getAttribute('aria-current')).toBe('true');
    find<HTMLButtonElement>('[data-key="2"]').click();
    expect(actions).toEqual([{ kind: 'native', stamp: 'menu-1', op: 'select', option: '2' }]);
    const apply = find<HTMLButtonElement>('[data-control="apply"]');
    expect(apply.textContent).toBe('Apply full access');
    expect(apply.classList.contains('is-dangerous')).toBe(true);
    apply.click();
    expect(actions.at(-1)).toEqual({ kind: 'native', stamp: 'menu-1', op: 'control', control: 'apply' });
  });

  it('offers measured movement with buttons and keyboard, without intercepting text editing', () => {
    card.update({ ...MENU, input: { label: 'Filter', value: '' } }, false);
    find<HTMLButtonElement>('.th-native__down').click();
    find('[data-key="2"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    find('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(actions).toEqual([
      { kind: 'native', stamp: 'menu-1', op: 'move', direction: 'down' },
      { kind: 'native', stamp: 'menu-1', op: 'move', direction: 'up' },
    ]);
    card.update({ ...MENU, canMove: false }, false);
    find('[data-key="2"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(actions).toHaveLength(2);
    expect(find<HTMLButtonElement>('.th-native__up').hidden).toBe(true);
  });

  it('keeps unsent input across polls, validates it, and applies only explicitly', () => {
    const menu = { ...MENU, input: { label: 'Search models', value: '', placeholder: 'Filter' } };
    card.update(menu, false);
    const input = find<HTMLInputElement>('input');
    input.focus();
    input.value = 'typed draft ';
    input.dispatchEvent(new Event('input'));
    card.update({ ...menu, stamp: 'menu-2' }, false);
    expect(find('input')).toBe(input);
    expect(input.value).toBe('typed draft ');
    expect(actions).toEqual([]);
    find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(actions).toEqual([{ kind: 'native', stamp: 'menu-2', op: 'input', text: 'typed draft ' }]);
    expect(input.maxLength).toBe(2048);
    for (const invalid of ['x'.repeat(2049), 'bad\u0001input', 'bad\u2028input']) {
      input.value = invalid;
      input.dispatchEvent(new Event('input'));
      find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
    expect(actions).toHaveLength(1);
  });

  it('rejects detached rows and controls from a previous snapshot or after teardown', () => {
    card.update(MENU, false);
    const oldRow = find<HTMLButtonElement>('[data-key="2"]');
    const oldApply = find<HTMLButtonElement>('[data-control="apply"]');
    card.update({ ...MENU, stamp: 'next', entries: [{ key: '2', label: 'A different action' }] }, false);
    oldRow.click();
    oldApply.click();
    expect(actions).toEqual([]);
    const current = find<HTMLButtonElement>('[data-key="2"]');
    card.teardown();
    current.click();
    expect(actions).toEqual([]);
  });

  it('blocks every remote action path while disabled', () => {
    card.update({ ...MENU, input: { label: 'Filter', value: '' } }, true);
    expect([...host.querySelectorAll('button, input')].every((el) => (el as HTMLButtonElement).disabled)).toBe(true);
    for (const button of host.querySelectorAll('button')) button.dispatchEvent(new Event('click'));
    find('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    find('[data-key="2"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(actions).toEqual([]);
  });

  it('dismisses passive reports locally, including in read-only mode', () => {
    card.update({ ...MENU, report: true, entries: [], controls: [], canMove: false }, true);
    find<HTMLButtonElement>('.th-native__dismiss').click();
    expect(dismissed).toBe(1);
    expect(actions).toEqual([]);
  });
});

import { isNativeInput, NATIVE_INPUT_LIMIT } from '@termhub/protocol/chat';
import type { NativeAction, ScreenNative } from '@termhub/protocol/chat';

import { t } from './i18n';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Вариант лишь передвигает указатель CLI. Подтверждение — отдельная кнопка его меню. */
export function mountNative(host: HTMLElement, act: (action: NativeAction) => void, dismiss?: () => void) {
  const card = el('section', 'th-live-q th-native');
  const heading = el('div', 'th-live-q__title');
  const body = el('pre', 'th-live-q__body');
  const list = el('div', 'th-live-q__opts th-native__entries');
  const form = el('form', 'th-native__form');
  const label = el('label', 'th-native__label');
  const input = el('input', 'th-input');
  input.type = 'text';
  input.maxLength = NATIVE_INPUT_LIMIT;
  input.autocomplete = 'off';
  const button = (cls: string, text: string, run: () => void): HTMLButtonElement => {
    const b = el('button', `th-btn ${cls}`, text);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  };
  const apply = button('th-native__apply', t('chat.native.apply'), () => submit());
  label.append(input);
  form.append(label, apply);
  const nav = el('div', 'th-native__nav');
  const up = button('th-native__up', t('chat.native.up'), () => move('up'));
  const down = button('th-native__down', t('chat.native.down'), () => move('down'));
  const controls = el('div', 'th-native__controls');
  const close = button('th-native__dismiss', t('chat.native.dismiss'), () => {
    if (active() && menu?.report) dismiss?.();
  });
  nav.append(up, down, controls, close);
  card.append(heading, body, list, form, nav);
  host.append(card);

  let menu: ScreenNative | undefined;
  let disabled = false;
  let disposed = false;
  let signature = '';
  const active = (): boolean => !disposed && card.parentElement === host;
  const invoke = (action: NativeAction): void => {
    if (active() && !disabled && !menu?.report && menu?.stamp === action.stamp) act(action);
  };
  const move = (direction: 'up' | 'down'): void => {
    if (menu?.canMove) invoke({ kind: 'native', stamp: menu.stamp, op: 'move', direction });
  };
  const syncInput = (): void => {
    apply.disabled = disabled || !menu?.input || !isNativeInput(input.value) || input.value === menu.input.value;
    input.setAttribute('aria-invalid', String(!isNativeInput(input.value)));
  };
  const submit = (): void => {
    syncInput();
    if (!apply.disabled && menu?.input) invoke({ kind: 'native', stamp: menu.stamp, op: 'input', text: input.value });
  };
  form.addEventListener('submit', (event) => { event.preventDefault(); submit(); });
  input.addEventListener('input', syncInput);
  card.addEventListener('keydown', (event) => {
    if (event.target === input || !menu?.canMove || disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      move(event.key === 'ArrowUp' ? 'up' : 'down');
    }
  });

  return {
    update(next: ScreenNative, off: boolean): void {
      if (disposed) return;
      const previous = menu;
      menu = next;
      disabled = off || menu.report === true;
      card.setAttribute('aria-label', menu.title);
      heading.textContent = menu.title;
      body.hidden = !menu.body;
      body.textContent = menu.body ?? '';
      form.hidden = !menu.input;
      if (menu.input) {
        if (!previous?.input || previous.id !== menu.id || previous.input.label !== menu.input.label || input.value === previous.input.value) {
          input.value = menu.input.value;
        }
        if (label.firstChild?.nodeType === Node.TEXT_NODE) label.firstChild.remove();
        label.prepend(document.createTextNode(menu.input.label));
        input.setAttribute('aria-label', menu.input.label);
        input.placeholder = menu.input.placeholder ?? '';
      }
      input.disabled = disabled;
      syncInput();
      up.hidden = down.hidden = !menu.canMove;
      up.disabled = down.disabled = disabled || !menu.canMove;
      close.hidden = !menu.report;
      close.disabled = !menu.report;
      const nextSignature = JSON.stringify([menu.stamp, menu.entries, menu.controls]);
      if (nextSignature !== signature) {
        signature = nextSignature;
        const stamp = menu.stamp;
        const focused = document.activeElement instanceof HTMLButtonElement && list.contains(document.activeElement)
          ? previous?.entries.find((entry) => entry.key === (document.activeElement as HTMLButtonElement).dataset.key) : undefined;
        let focus: HTMLButtonElement | undefined;
        const rows = menu.entries.map((entry) => {
          const row = button('th-live-q__opt th-native__entry', '', () => {
            if (row.parentElement === list) invoke({ kind: 'native', stamp, op: 'select', option: entry.key });
          });
          row.dataset.key = entry.key;
          row.append(el('span', 'th-live-q__opt-label', entry.label));
          if (entry.hint) row.append(el('span', 'th-live-q__opt-hint', entry.hint));
          if (entry.selected) {
            row.classList.add('is-pointer');
            row.setAttribute('aria-current', 'true');
          }
          if (!disabled && focused?.key === entry.key && focused.label === entry.label && focused.hint === entry.hint) focus = row;
          return row;
        });
        list.replaceChildren(...rows);
        controls.replaceChildren(...menu.controls.map((control) => {
          const label = next.command === 'btw' || next.command === 'notice' ? t(`chat.${next.command}.${control.id}`) : control.label;
          const b = button('th-native__control', label, () => {
            if (b.parentElement === controls) invoke({ kind: 'native', stamp, op: 'control', control: control.id });
          });
          b.dataset.control = control.id;
          b.classList.toggle('is-dangerous', control.dangerous === true);
          return b;
        }));
        focus?.focus({ preventScroll: true });
      }
      for (const b of [...list.querySelectorAll('button'), ...controls.querySelectorAll('button')]) b.disabled = disabled;
    },
    teardown(): void { disposed = true; card.remove(); },
  };
}

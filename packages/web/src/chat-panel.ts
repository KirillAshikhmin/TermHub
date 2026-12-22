import { iconButton } from './ui';

let panelId = 0;

/** На телефоне панель свёрнута до кнопки. При смене ширины переносим сами
 *  элементы управления, чтобы сохранить их состояние и обработчики. */
export function compactPanel(
  panel: HTMLElement, icon: string, label: string,
  arrange: (mobile: boolean, toggle: HTMLButtonElement) => void,
  desktopVisible = true,
) {
  const media = window.matchMedia?.('(max-width: 600px), (pointer: coarse)');
  let mobile = false, expanded = false, available = true;
  const toggle = iconButton(icon, label, () => { expanded = !expanded; sync(); });
  panel.id = `th-chat-panel-${++panelId}`;
  toggle.setAttribute('aria-controls', panel.id);
  const sync = (): void => {
    toggle.hidden = !mobile || !available;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.classList.toggle('is-on', expanded);
    panel.hidden = !available || !(mobile ? expanded : desktopVisible);
  };
  const layout = (): void => {
    mobile = !!media?.matches;
    expanded = false;
    arrange(mobile, toggle);
    sync();
  };
  const close = (): void => { if (expanded) { expanded = false; sync(); } };
  const outside = (event: Event): void => {
    const target = event.target;
    if (expanded && target instanceof Node && !panel.contains(target) && !toggle.contains(target)) close();
  };
  const escape = (event: KeyboardEvent): void => {
    if (!expanded || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    close();
    toggle.focus();
  };
  layout();
  media?.addEventListener?.('change', layout);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  panel.addEventListener('keydown', escape);
  toggle.addEventListener('keydown', escape);
  return {
    close,
    setAvailable(on: boolean) {
      if (available === on) return;
      available = on;
      if (!on) expanded = false;
      sync();
    },
    teardown() {
      media?.removeEventListener?.('change', layout);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      panel.removeEventListener('keydown', escape);
      toggle.remove();
    },
  };
}

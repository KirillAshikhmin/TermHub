import { RESUME_QUERY_LIMIT, isResumeQuery } from '@termhub/protocol/chat';
import type { ResumeAction, ResumeOperation, ScreenResume } from '@termhub/protocol/chat';

import { t } from './i18n';

export function mountResume(host: HTMLElement, act: (action: ResumeAction) => void) {
  const card = document.createElement('section');
  card.className = 'th-live-q th-resume';
  card.setAttribute('aria-label', t('chat.resume.title'));
  const heading = document.createElement('div');
  heading.className = 'th-live-q__title';
  heading.textContent = t('chat.resume.title');
  const form = document.createElement('form');
  form.className = 'th-resume__search';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'th-input';
  input.maxLength = RESUME_QUERY_LIMIT;
  input.placeholder = t('chat.resume.searchTitle');
  input.setAttribute('aria-label', t('chat.resume.searchTitle'));
  input.autocomplete = 'off';

  let menu: ScreenResume | undefined;
  let disabled = false;
  const invoke = (op: ResumeOperation): void => {
    if (menu && !disabled) act({ kind: 'resume', stamp: menu.stamp, ...op });
  };
  const button = (label: string, run?: () => void): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = run ? 'button' : 'submit';
    b.className = 'th-btn';
    b.textContent = label;
    if (run) b.addEventListener('click', run);
    return b;
  };

  const submit = button(t('chat.resume.search'));
  const clear = button(t('chat.resume.clear'), () => {
    input.value = '';
    invoke({ op: 'search', query: '' });
  });
  const list = document.createElement('div');
  list.className = 'th-resume__entries th-live-q__opts';
  const empty = document.createElement('div');
  empty.className = 'th-resume__info';
  empty.setAttribute('role', 'status');
  const nav = document.createElement('div');
  nav.className = 'th-resume__nav';
  const prev = button(t('chat.resume.prev'), () => invoke({ op: 'move', direction: 'up' }));
  const next = button(t('chat.resume.next'), () => invoke({ op: 'move', direction: 'down' }));
  const summary = document.createElement('span');
  summary.className = 'th-resume__info';
  summary.setAttribute('aria-live', 'polite');
  const cancel = button(t('chat.resume.cancel'), () => invoke({ op: 'cancel' }));
  nav.append(prev, next, summary, cancel);
  form.append(input, submit, clear);
  card.append(heading, form, list, empty, nav);
  host.append(card);

  const syncSearch = (): void => {
    const query = input.value.trim();
    submit.disabled = disabled || !isResumeQuery(query) || menu?.query === query;
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!submit.disabled) invoke({ op: 'search', query: input.value.trim() });
  });
  input.addEventListener('input', syncSearch);

  let entries = '';
  return {
    update(nextMenu: ScreenResume, off: boolean): void {
      const previous = menu;
      if (!menu || input.value === menu.query) {
        if (input.value !== nextMenu.query) input.value = nextMenu.query;
      }
      menu = nextMenu;
      disabled = off;
      input.readOnly = off;
      syncSearch();
      const clearable = menu.canClear || menu.query !== '';
      clear.disabled = off || !clearable;
      clear.hidden = !clearable;
      prev.disabled = off || !(menu.canMoveUp ?? menu.entries.length > 0);
      next.disabled = off || !(menu.canMoveDown ?? menu.entries.length > 0);
      cancel.disabled = off;
      summary.textContent = menu.entries.length > 0 ? menu.summary ?? '' : '';
      empty.hidden = menu.entries.length > 0;
      empty.textContent = menu.query ? t('chat.resume.noMatches') : t('chat.resume.noConversations');

      const signature = JSON.stringify(menu.entries);
      if (signature !== entries) {
        entries = signature;
        const active = document.activeElement;
        const focusedKey = active instanceof HTMLButtonElement && list.contains(active) ? active.dataset.key : undefined;
        const focused = previous?.entries.find((entry) => entry.key === focusedKey);
        let focus: HTMLButtonElement | undefined;
        const rows = menu.entries.map((entry) => {
          const row = button('', () => {
            if (row.parentElement === list) invoke({ op: 'select', option: entry.key });
          });
          row.className = 'th-resume__entry th-live-q__opt';
          row.dataset.key = entry.key;
          row.disabled = off;
          if (entry.selected) {
            row.classList.add('is-pointer');
            row.setAttribute('aria-current', 'true');
          }
          const label = document.createElement('span');
          label.textContent = entry.label;
          row.append(label);
          if (entry.meta) {
            const meta = document.createElement('small');
            meta.className = 'th-resume__info';
            meta.textContent = entry.meta;
            row.append(meta);
          }
          if (!off && focused && entry.key === focused.key && entry.label === focused.label && entry.meta === focused.meta) {
            focus = row;
          }
          return row;
        });
        list.replaceChildren(...rows);
        focus?.focus({ preventScroll: true });
      } else {
        for (const row of list.querySelectorAll('button')) row.disabled = off;
      }
    },
    teardown: () => card.remove(),
  };
}

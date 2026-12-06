import './chat-action-groups.css';

import { t } from './i18n';
import { appendChatTime } from './chat-time';
import type { FeedEntry, ToolResult } from './transport';

interface ActionRow {
  entry: FeedEntry;
  row: HTMLElement;
}

interface ActionGroup {
  el: HTMLElement;
  summary: HTMLButtonElement;
  label: HTMLElement;
  running: HTMLElement;
  errors: HTMLElement;
  rows: ActionRow[];
  open: boolean;
}

function stateOf(entry: FeedEntry, row?: HTMLElement): ToolResult['state'] | undefined {
  // Подробности обновляют метку, не заменяя исходную запись страницы.
  const mark = row?.querySelector('.th-tool__mark');
  for (const state of ['done', 'running', 'failed', 'stopped'] as const) {
    if (mark?.classList.contains(`is-${state}`)) return state;
  }
  return entry.result?.state;
}

function needsAttention(entry: FeedEntry, row?: HTMLElement): boolean {
  const state = stateOf(entry, row);
  return state === 'running' || state === 'failed' || state === 'stopped' || !!row?.querySelector('.th-tool__error');
}

export function importantChatAction(entry: FeedEntry, row?: HTMLElement): boolean {
  return needsAttention(entry, row)
    || Boolean(entry.assets?.length || entry.sources?.length || entry.activity?.length)
    || row?.dataset.rich === 'true'
    || Boolean(row?.querySelector('.th-rich-card, .th-rich-source'));
}

/** Переставляем только изменившихся соседей: открытые подробности и карточки
 *  продолжают жить в тех же узлах при подкачке с обоих краёв. */
function arrange(parent: HTMLElement, nodes: HTMLElement[]): void {
  let next = parent.firstChild;
  for (const node of nodes) {
    if (node === next) next = next.nextSibling;
    else parent.insertBefore(node, next);
  }
  while (next) {
    const following = next.nextSibling;
    next.remove();
    next = following;
  }
}

/** Только представление чата: записи, поиск и запросы подробностей принадлежат ленте. */
export function mountChatActionGroups(host: HTMLElement, onLayout: () => void) {
  let records: ActionRow[] = [];
  let groups: ActionGroup[] = [];
  let membership = new Map<HTMLElement, ActionGroup>();
  let showActions = true;
  const revealed = new Set<HTMLElement>();

  const refresh = (): void => {
    for (const { entry, row } of records) {
      if (entry.kind !== 'tool' || entry.questions?.length) continue;
      const group = membership.get(row);
      const showAction = revealed.has(row) || (showActions
        ? !group || group.open || importantChatAction(entry, row)
        : needsAttention(entry, row));
      const resultOnly = !showAction && !showActions && !!row.querySelector('.th-rich-card, .th-rich-sources');
      row.classList.toggle('is-result-only', resultOnly);
      row.hidden = !showAction && !resultOnly;
    }
    for (const group of groups) {
      const actions = group.rows.filter(({ entry }) => !entry.resultEntry);
      const done = actions.filter(({ entry, row }) => stateOf(entry, row) === 'done').length;
      const running = actions.filter(({ entry, row }) => stateOf(entry, row) === 'running').length;
      const errors = actions.filter(({ entry, row }) => stateOf(entry, row) === 'failed' || row.querySelector('.th-tool__error')).length;
      group.label.textContent = t(done === actions.length ? 'chat.actions.done' : 'chat.actions.count', { n: actions.length });
      group.running.textContent = running ? t('chat.actions.running', { n: running }) : '';
      group.running.hidden = running === 0;
      group.errors.textContent = errors ? t('chat.actions.errors', { n: errors }) : '';
      group.errors.hidden = errors === 0;
      group.summary.setAttribute('aria-expanded', String(group.open));
      group.summary.hidden = !showActions;
      group.el.hidden = !showActions && group.rows.every(({ row }) => row.hidden);
    }
    onLayout();
  };

  const createGroup = (open: boolean): ActionGroup => {
    const el = document.createElement('div');
    el.className = 'th-chat-actions';
    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'th-chat-actions__summary';
    const label = document.createElement('span');
    label.className = 'th-chat-actions__label';
    const running = document.createElement('span');
    running.className = 'th-chat-actions__running';
    const errors = document.createElement('span');
    errors.className = 'th-chat-actions__errors';
    summary.append(label, running, errors);
    el.append(summary);
    const group: ActionGroup = { el, summary, label, running, errors, rows: [], open };
    summary.addEventListener('click', () => {
      group.open = !group.open;
      for (const { row } of group.rows) revealed.delete(row);
      refresh();
    });
    return group;
  };

  return {
    update(entries: FeedEntry[], nodes: Map<string, HTMLElement>, visible: boolean): void {
      const active = document.activeElement;
      const focused = active instanceof HTMLElement && host.contains(active) ? active : null;
      showActions = visible;
      records = entries.flatMap((entry) => {
        const row = nodes.get(entry.id);
        return row ? [{ entry, row }] : [];
      });
      const nextGroups: ActionGroup[] = [];
      const nextMembership = new Map<HTMLElement, ActionGroup>();
      const children: HTMLElement[] = [];
      let run: ActionRow[] = [];
      const finishRun = (): void => {
        if (run.length < 2 || run.every(({ entry }) => entry.resultEntry)) {
          children.push(...run.map(({ row }) => row));
        } else {
          // При prepend новый первый курсор ещё не знает о группе — ищем любого
          // прежнего участника, чтобы не потерять раскрытие и её кнопку.
          const group = run.map(({ row }) => membership.get(row)).find(Boolean)
            ?? createGroup(run.some(({ row }) => row.classList.contains('is-open') || (focused && row.contains(focused))));
          group.rows = run;
          group.summary.querySelector('time')?.remove();
          appendChatTime(group.summary, run.reduce((at, { entry }) => entry.at || at, 0));
          arrange(group.el, [group.summary, ...run.map(({ row }) => row)]);
          for (const { row } of run) nextMembership.set(row, group);
          nextGroups.push(group);
          children.push(group.el);
        }
        run = [];
      };
      for (const record of records) {
        if (record.entry.kind === 'tool' && !record.entry.questions?.length) run.push(record);
        else {
          finishRun();
          children.push(record.row);
        }
      }
      finishRun();
      groups = nextGroups;
      membership = nextMembership;
      arrange(host, children);
      refresh();
      if (focused?.isConnected && document.activeElement !== focused && !focused.closest('[hidden]')) focused.focus({ preventScroll: true });
    },
    setVisible(visible: boolean): void {
      showActions = visible;
      revealed.clear();
      refresh();
    },
    reveal(row: HTMLElement): void {
      const group = membership.get(row);
      if (!group && !row.hidden && !row.classList.contains('is-result-only')) return;
      if (group) group.open = true;
      revealed.add(row);
      refresh();
    },
    refresh,
    reset(): void {
      records = [];
      groups = [];
      membership.clear();
      revealed.clear();
    },
  };
}

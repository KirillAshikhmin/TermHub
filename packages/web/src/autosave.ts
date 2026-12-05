import { AUTOSAVE_LIMIT, type AutosaveLayout, type WorkbenchView } from '@termhub/protocol/workbench';
import { bellUnseen } from './bell-seen';
import { negotiateCaps } from './capabilities';
import { readManualOrder, readSortMode, sortSessions } from './session-sort';
import { groupSessions } from './session-view';
import { isDesktop, readTermPrefs } from './term-prefs';
import type { Transport } from './transport';
import { readRestoredOrder } from './workbench-layout';

export function autosaveOwner(source: Transport): boolean {
  return !source.clientScope && source.isStreaming !== false && navigator.onLine !== false
    && (source.mode !== 'relay' || (!!source.storageKey && source.clientScopeConfirmed === true));
}

export type LayoutSelection = Pick<AutosaveLayout, 'active' | 'panes' | 'views'>;

/** Одна очередь на окно. При смене агента отменяет и таймер, и ожидающий list. */
export function createAutosaveController() {
  let current: Transport | undefined, key: string | undefined;
  let selection: LayoutSelection | undefined;
  let views = new Map<string, WorkbenchView>();
  let sequence = 0, timer = 0, last = '', requested = false, sessionScreen = false;
  const visible = () => document.visibilityState === 'visible' && document.hasFocus();
  const schedule = () => {
    window.clearTimeout(timer);
    const generation = ++sequence, source = current;
    if (!requested || !source || !autosaveOwner(source) || !visible()) return;
    const valid = () => generation === sequence && source === current && source.storageKey === key && autosaveOwner(source) && visible();
    timer = window.setTimeout(() => {
      void (async () => {
        if (!valid() || !(await negotiateCaps(source)).includes('autosave') || !valid()) return;
        const rows = await source.list();
        if (!valid() || !rows.length) return;
        const restored = readRestoredOrder(source);
        const sorted = sortSessions(rows, restored ? 'manual' : readSortMode(), bellUnseen, restored ?? readManualOrder());
        const grouped = !restored && (!sessionScreen || (isDesktop() && readTermPrefs().sideTabs));
        const order = (grouped ? groupSessions(sorted) : sorted).slice(0, AUTOSAVE_LIMIT).map(s => s.name);
        const active = selection?.active && order.includes(selection.active) ? selection.active : undefined;
        const panes = selection?.panes?.filter(n => order.includes(n));
        const request = { action: 'autosave-layout' as const, order, views: Object.fromEntries([...views, ...Object.entries(selection?.views ?? {})].filter(([n]) => order.includes(n))),
          ...(active && { active }), ...(active && panes && panes.length >= 2 && panes.includes(active) && { panes }) };
        const signature = JSON.stringify(request);
        if (signature === last || !valid()) return;
        const result = await source.workbench(request);
        if (valid() && result.ok) last = signature;
      })().catch(() => { /* Новый показ или периодический опрос повторит запись. */ });
    }, 350);
  };
  const orderChanged = () => {
    if (current && autosaveOwner(current) && visible()) {
      if (!sessionScreen) selection = undefined;
      requested = true; schedule();
    }
  };
  const refocus = () => { if (sessionScreen) { last = ''; schedule(); } };
  window.addEventListener('termhub:session-order', orderChanged);
  window.addEventListener('focus', refocus);
  document.addEventListener('visibilitychange', refocus);
  const interval = window.setInterval(() => { if (sessionScreen) schedule(); }, 15_000);
  return {
    select(source?: Transport | null, next?: LayoutSelection) {
      if (current !== (source ?? undefined) || key !== source?.storageKey || !source || !autosaveOwner(source)) {
        window.clearTimeout(timer); sequence++; last = ''; requested = false; selection = undefined; views = new Map();
      }
      current = source ?? undefined; key = source?.storageKey; sessionScreen = !!next;
      if (!current || !autosaveOwner(current)) return;
      if (next) {
        selection = next; requested = true;
        if (visible()) for (const [name, view] of Object.entries(next.views ?? {})) {
          views.delete(name); views.set(name, view);
        }
        while (views.size > AUTOSAVE_LIMIT) views.delete(views.keys().next().value!);
        schedule();
      }
    },
    stop() {
      current = undefined; sequence++;
      window.clearTimeout(timer); window.clearInterval(interval);
      window.removeEventListener('focus', refocus); document.removeEventListener('visibilitychange', refocus);
      window.removeEventListener('termhub:session-order', orderChanged);
    },
  };
}

import type { AutosaveStatus, WorkbenchRequest } from '@termhub/protocol/workbench';
import { autosaveOwner } from './autosave';
import { negotiateCaps } from './capabilities';
import { t } from './i18n';
import type { Transport } from './transport';
import { applyRestoredWorkspace } from './workbench-layout';

function text(tag: string, value: string) {
  const el = document.createElement(tag); el.textContent = value; return el;
}
function button(key: string, run: () => void) {
  const el = document.createElement('button'); el.type = 'button'; el.className = 'th-workbench__button';
  el.textContent = t(key); el.onclick = run; return el;
}

export function mountAutosavePanel(root: HTMLElement, source: Transport, screen: 'dashboard' | 'projects') {
  const key = source.storageKey;
  let alive = true, busy = false, reading = false, interacting = false, signature = '';
  const allowed = () => alive && source.storageKey === key && autosaveOwner(source);
  const showError = (msg: string) => {
    const el = text('p', msg); el.className = 'th-workbench__error'; el.setAttribute('role', 'alert'); root.append(el);
  };
  const request = async (req: WorkbenchRequest) => {
    if (!allowed()) throw new Error(t('workbench.unavailable'));
    const r = await source.workbench(req);
    if (!allowed()) throw new Error(t('workbench.unavailable'));
    if (!r.ok) throw new Error(t('workbench.' + r.reason) + ' ' + r.detail);
    if (r.action !== req.action) throw new Error(t('workbench.error'));
    return r;
  };
  function render(status: AutosaveStatus) {
    root.replaceChildren();
    const recovery = status.recovery, copy = recovery ?? status.current;
    if (screen === 'dashboard' && !recovery && !status.error) { root.hidden = true; return; }
    root.hidden = false; root.className = 'th-workbench__card th-autosave';
    root.append(text('h2', t(recovery ? 'autosave.recovery' : 'autosave.title')));
    if (status.error) showError(status.error);
    if (!copy) { if (screen === 'projects') root.append(text('p', t('autosave.waiting'))); return; }
    root.append(text('p', t('autosave.summary', { count: String(copy.count), time: new Date(copy.updatedAt).toLocaleString() })));
    if (copy.overflow) showError(t('autosave.overflow', { count: String(copy.overflow) }));
    for (const issue of copy.issues) root.append(text('p', issue.session + ' — ' + issue.detail));
    const actions = document.createElement('div'); actions.className = 'th-workbench__actions';
    const details = document.createElement('div'), outcomes = document.createElement('div');
    outcomes.setAttribute('aria-live', 'polite');
    const fresh = document.createElement('input'); fresh.type = 'checkbox';
    const target = { workspaceId: copy.id, revision: copy.revision };
    const act = (run: () => Promise<void>) => {
      if (busy || !allowed()) return;
      busy = true; interacting = true;
      for (const b of actions.querySelectorAll('button')) b.disabled = true;
      void run().catch(err => { if (allowed()) showError(err instanceof Error ? err.message : t('workbench.error')); })
        .finally(() => { busy = false; for (const b of actions.querySelectorAll('button')) b.disabled = false; });
    };
    const restore = button('autosave.restore', () => act(async () => {
      const result = await request({ action: 'autosave-restore', ...target, allowFresh: fresh.checked });
      if (result.action !== 'autosave-restore') return;
      outcomes.replaceChildren();
      const complete = !copy.overflow && result.restore.entries.every(e => e.status !== 'failed' && !e.detail);
      if (complete && Object.keys(result.restore.mapping).length) { applyRestoredWorkspace(result.restore, source, { preservePaneOrder: true }); return; }
      for (const row of result.restore.entries) {
        const line = text('p', [row.session ?? row.entryId, t('workbench.restored.' + row.status), row.detail].filter(Boolean).join(' — '));
        line.dataset.restoreStatus = row.status; outcomes.append(line);
      }
      if (Object.keys(result.restore.mapping).length) {
        const open = button('workbench.openWorkspace', () => { if (allowed()) applyRestoredWorkspace(result.restore, source, { preservePaneOrder: true }); }); open.dataset.autosaveOpen = ''; outcomes.append(open);
      }
    }));
    restore.dataset.autosaveRestore = '';
    const inspect = button('workbench.inspectWorkspace', () => act(async () => {
      const result = await request({ action: 'autosave-inspect', ...target });
      if (result.action !== 'autosave-inspect') return;
      details.replaceChildren();
      for (const entry of result.inspection.entries) details.append(text('p', [entry.session, t('workbench.inspect.' + entry.status), entry.resume?.id, entry.detail].filter(Boolean).join(' — ')));
      const label = document.createElement('label'); label.className = 'th-workbench__check';
      label.append(fresh, document.createTextNode(t('workbench.allowFresh'))); details.append(label);
    }));
    inspect.dataset.autosaveInspect = ''; actions.append(restore, inspect);
    if (recovery) {
      let armed = false;
      const dismiss = button('autosave.dismiss', () => {
        if (!armed) { armed = true; interacting = true; dismiss.textContent = t('workbench.confirmDelete'); return; }
        act(async () => { await request({ action: 'autosave-dismiss', ...target }); interacting = false; signature = ''; await refresh(true); });
      });
      dismiss.dataset.autosaveDismiss = ''; actions.append(dismiss);
    }
    root.append(details, actions, outcomes);
  }
  async function refresh(force = false) {
    if (!allowed()) { root.replaceChildren(); root.hidden = true; signature = ''; return; }
    if (reading || (!force && (interacting || busy))) return;
    reading = true;
    try {
      if (!(await negotiateCaps(source)).includes('autosave') || !allowed()) return;
      const r = await request({ action: 'autosave-status' });
      if (r.action !== 'autosave-status') return;
      const next = JSON.stringify(r.autosave);
      if (next !== signature) { signature = next; render(r.autosave); }
    } catch (err) {
      if (allowed() && screen === 'projects') { root.replaceChildren(); root.hidden = false; showError(err instanceof Error ? err.message : t('workbench.error')); }
    } finally { reading = false; }
  }
  root.hidden = true;
  return { refresh, stop: () => { alive = false; } };
}

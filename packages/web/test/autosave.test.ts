// @vitest-environment happy-dom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createAutosaveController } from '../src/autosave';
import { mountAutosavePanel } from '../src/autosave-panel';
import type { Transport } from '../src/transport';
import type { WorkbenchRequest } from '@termhub/protocol/workbench';
import { forgetCaps } from '../src/capabilities';

const rpc = vi.fn();
const agent = (over = {}) => ({
  mode: 'relay', storageKey: 'agent:a', isStreaming: true, clientScopeConfirmed: true, clientScope: null,
  list: async () => ['a', 'b', 'c'].map((name,i) => ({ name, activityTs: -i })),
  capabilities: async () => ['autosave'], workbench: rpc, ...over,
}) as unknown as Transport;
beforeEach(() => {
  rpc.mockReset(); forgetCaps(); localStorage.clear();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('saves the visible owner’s active pane, pane order, per-session views and all tabs', async () => {
  vi.useFakeTimers(); const controller = createAutosaveController(); const source = agent();
  rpc.mockResolvedValue({ ok:true, action:'autosave-layout' });
  controller.select(source, { active: 'c', views: { c: 'files' } });
  controller.select(source, { active: 'b', panes: ['b','a'], views: { b:'repo',a:'term' } });
  await vi.advanceTimersByTimeAsync(700);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls[0][0]).toMatchObject({ action:'autosave-layout',order:['a','b','c'],active:'b',panes:['b','a'],views:{c:'files',b:'repo',a:'term'} });
  controller.stop();
});
it('drops delayed updates after a source switch and skips background, offline and unconfirmed or guest sources', async () => {
  vi.useFakeTimers(); const controller = createAutosaveController(); const source = agent();
  controller.select(source, { active:'a',views:{a:'chat'} }); controller.select(agent({storageKey:'agent:b'}));
  await vi.advanceTimersByTimeAsync(700);
  for (const over of [{ isStreaming:false }, { clientScopeConfirmed:false }, { clientScope:{ session:'a' } }]) {
    controller.select(agent(over), {active:'a'}); await vi.advanceTimersByTimeAsync(700);
  }
  controller.select(source, {active:'a'}); vi.mocked(document.hasFocus).mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(700);
  expect(rpc).not.toHaveBeenCalled(); controller.stop();
});
it('shows recovery on the dashboard and keeps partial failures visible before opening a successful session', async () => {
  const root = document.createElement('section'); document.body.append(root);
  rpc.mockImplementation(async (r: WorkbenchRequest) => {
    if (r.action === 'autosave-status') return { ok:true,action:r.action,autosave:{ recovery:{id:'copy',revision:2,updatedAt:12,count:2,issues:[],overflow:0} } };
    if (r.action === 'autosave-restore') return { ok:true,action:r.action,restore:{ workspaceId:'copy',revision:2,layout:{mode:'single',active:'e',order:['e'],views:{e:'term'}},mapping:{e:'a'},entries:[{entryId:'e',status:'reused',session:'a'},{entryId:'f',session:'b',status:'failed',detail:'Missing directory'}] } };
  });
  const panel = mountAutosavePanel(root, agent(), 'dashboard'); await panel.refresh();
  expect(rpc.mock.calls.map(c=>c[0].action)).toEqual(['autosave-status']);
  root.querySelector<HTMLButtonElement>('[data-autosave-restore]')!.click();
  await vi.waitFor(() => expect(root.textContent).toContain('Missing directory'));
  expect(rpc.mock.calls[1][0]).toEqual({action:'autosave-restore',workspaceId:'copy',revision:2,allowFresh:false});
  expect(root.querySelector('[data-autosave-open]')).not.toBeNull();
  panel.stop(); root.remove();
});

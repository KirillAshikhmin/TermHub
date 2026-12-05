// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mountDashboard } from '../src/dashboard';
import { mountSessionTabs } from '../src/tabs';
import { applyRestoredWorkspace, readRestoredLayout } from '../src/workbench-layout';
import { forgetCaps } from '../src/capabilities';
import { setLang } from '../src/i18n';
import type { Transport } from '../src/transport';

let cleanup: (() => void) | undefined;
beforeEach(() => { localStorage.clear(); forgetCaps(); setLang('en'); document.body.replaceChildren(); });
afterEach(() => { cleanup?.(); cleanup = undefined; });
function fixture(key = 'saved-source'): Transport {
  return {
    mode: 'relay', storageKey: key, clientScope: null, clientScopeConfirmed: true,
    list: async () => ['alpha', 'beta', 'gamma'].map((name, i) => ({ name, path: `/p/${name}`, command: 'zsh', title: '', bell: false, activityTs: 300 - i * 100, attached: 0 })),
    caffeinate: async () => ({ supported: false, active: false }), capabilities: async () => [], dirs: async () => [], gradle: async () => null,
    feed: async () => ({ ok: false, reason: 'no-transcript', detail: 'none' }),
  } as unknown as Transport;
}
function restore(transport: Transport) {
  applyRestoredWorkspace({ workspaceId: 'saved', revision: 1, mapping: { a: 'alpha', b: 'beta', g: 'gamma' },
    entries: [{ entryId: 'a', status: 'reused', session: 'alpha' }, { entryId: 'b', status: 'reused', session: 'beta' }, { entryId: 'g', status: 'reused', session: 'gamma' }],
    layout: { mode: 'single', active: 'g', order: ['g', 'b', 'a'], views: { a: 'term', b: 'term', g: 'term' } },
  }, transport);
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
describe('scoped restored session order', () => {
  it('orders dashboard cards from this source and releases the override after an explicit sort choice', async () => {
    const transport = fixture(); restore(transport);
    const root = document.createElement('div'); document.body.append(root);
    cleanup = mountDashboard(root, transport); await settle();
    const names = () => [...root.querySelectorAll('.th-grid .th-card__name')].map((n) => n.textContent);
    expect(names()).toEqual(['gamma', 'beta', 'alpha']);
    const select = root.querySelector<HTMLSelectElement>('.th-sort__select')!;
    select.value = 'name'; select.dispatchEvent(new Event('change')); await settle();
    expect(names()).toEqual(['alpha', 'beta', 'gamma']);
    expect(readRestoredLayout(transport)?.views.gamma).toBe('term');
    cleanup(); cleanup = mountDashboard(root, fixture()); await settle();
    expect(names()).toEqual(['alpha', 'beta', 'gamma']);
  });
  it('uses the saved order in session tabs without copying it to another agent', async () => {
    const transport = fixture(); restore(transport);
    const tabs = mountSessionTabs({ transport, current: 'alpha', onSwitch() {}, onCreate() {}, onKill() {} });
    document.body.append(tabs.el); cleanup = tabs.teardown; await settle();
    const names = () => [...tabs.el.querySelectorAll('.th-tabs > .th-tab .th-tab__name')].map((n) => n.textContent);
    expect(names()).toEqual(['gamma', 'beta', 'alpha']);
    tabs.teardown(); tabs.el.remove();
    const other = mountSessionTabs({ transport: fixture('other-source'), current: 'alpha', onSwitch() {}, onCreate() {}, onKill() {} });
    document.body.append(other.el); cleanup = other.teardown; await settle();
    expect([...other.el.querySelectorAll('.th-tabs > .th-tab .th-tab__name')].map((n) => n.textContent)).toEqual(['alpha', 'beta', 'gamma']);
  });
});

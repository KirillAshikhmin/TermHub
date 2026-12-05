// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceRestore } from '@termhub/protocol/workbench';
import type { Transport } from '../src/transport';
import { applyRestoredWorkspace, readRestoredLayout, purgeRestoredLayout } from '../src/workbench-layout';

const transport = (storageKey: string, guest = false) => ({ mode: 'relay', storageKey, clientScopeConfirmed: true, clientScope: guest ? { session: 'one', write: false, files: true } : null }) as unknown as Transport;
const result = (): WorkspaceRestore => ({
  workspaceId: 'saved', revision: 3,
  mapping: { first: 'one', second: 'two1', third: 'three', failed: 'not-live' },
  entries: [{ entryId: 'first', session: 'one', status: 'reused' }, { entryId: 'second', session: 'two1', status: 'resumed' }, { entryId: 'third', session: 'three', status: 'created' }, { entryId: 'failed', status: 'failed', detail: 'no directory' }],
  layout: { mode: 'split', order: ['third', 'second', 'failed', 'first'], active: 'second', views: { first: 'term', second: 'chat', third: 'repo', failed: 'files' }, panes: ['second', 'third', 'failed'] },
});
beforeEach(() => { localStorage.clear(); location.hash = '#/projects'; });

describe('restored workbench layout', () => {
  it('maps successful entries in saved order, preserves views/active, and excludes failed panes', () => {
    applyRestoredWorkspace(result(), transport('agent-A:key-A'));
    expect(location.hash).toBe('#/split/three/two1');
    expect(readRestoredLayout(transport('agent-A:key-A'))).toMatchObject({ order: ['three', 'two1', 'one'], panes: ['three', 'two1'], active: 'two1', views: { one: 'term', two1: 'chat', three: 'repo' } });
    expect(readRestoredLayout(transport('agent-A:key-A'), ['one', 'two1'])).toMatchObject({ order: ['two1', 'one'], active: 'two1', views: { one: 'term', two1: 'chat' } });
  });
  it('keeps identical names separate by agent/client source and rejects guest access', () => {
    applyRestoredWorkspace(result(), transport('agent-A:key-A'));
    expect(readRestoredLayout(transport('agent-A:key-B'))).toBeUndefined();
    expect(readRestoredLayout(transport('agent-B:key-A'))).toBeUndefined();
    expect(readRestoredLayout(transport('agent-A:key-A', true))).toBeUndefined();
    expect(readRestoredLayout({ ...transport('agent-A:key-A'), clientScopeConfirmed: false })).toBeUndefined();
    expect(localStorage.getItem('termhub.sessionView')).toBeNull();
    expect(localStorage.getItem('termhub.sessionOrder')).toBeNull();
  });
  it('purges only the revoked source', () => {
    applyRestoredWorkspace(result(), transport('agent-A'));
    applyRestoredWorkspace(result(), transport('agent-B'));
    purgeRestoredLayout({ origin: location.origin, storageKey: 'agent-A' });
    expect(readRestoredLayout(transport('agent-A'))).toBeUndefined();
    expect(readRestoredLayout(transport('agent-B'))).toBeDefined();
  });
  it.each([['chat', '#/sfeed/two1'], ['term', '#/term/two1'], ['files', '#/sfiles/two1/'], ['repo', '#/srepo/two1/']] as const)('opens the selected single %s view', (view, hash) => {
    const r = result(); r.layout.mode = 'single'; r.layout.views.second = view;
    applyRestoredWorkspace(r, transport('single-agent'));
    expect(location.hash).toBe(hash);
  });
  it('uses a successful fallback when active failed and never navigates on total failure', () => {
    const r = result(); r.layout.mode = 'single'; r.layout.active = 'failed';
    applyRestoredWorkspace(r, transport('partial'));
    expect(location.hash).toBe('#/srepo/three/');
    location.hash = '#/projects';
    r.entries = r.entries.map((entry) => ({ entryId: entry.entryId, status: 'failed' }));
    applyRestoredWorkspace(r, transport('failed'));
    expect(location.hash).toBe('#/projects');
    expect(readRestoredLayout(transport('failed'))).toBeUndefined();
  });
  it('ignores malformed persisted values and validates names before generating routes', () => {
    const r = result(); r.mapping.second = 'bad\nsession';
    applyRestoredWorkspace(r, transport('invalid'));
    expect(location.hash).not.toContain('bad');
    const key = Object.keys(localStorage).find((key) => key.startsWith('termhub.workbenchLayout'))!;
    localStorage.setItem(key, '{broken');
    expect(readRestoredLayout(transport('invalid'))).toBeUndefined();
  });
});

it('opens an automatic checkpoint in pane order and retains all 256 tab positions', () => {
  const r = result();
  for (let i=0;i<252;i++) {
    const id = 's'+i; r.layout.order.push(id); r.layout.views[id]='term'; r.mapping[id]=id;
    r.entries.push({ entryId:id,session:id,status:'created' });
  }
  applyRestoredWorkspace(r, transport('autosave'), { preservePaneOrder: true });
  expect(location.hash).toBe('#/split/two1/three');
  expect(readRestoredLayout(transport('autosave'))?.order.at(-1)).toBe('s251');
});

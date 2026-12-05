import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ResumeDescriptor, WorkbenchResult } from '../../protocol/src/workbench.js';
import { WorkbenchService, type WorkbenchSessionSource, type WorkbenchReviews } from '../src/workbench.js';

let dir: string;
let root: string;
let service: WorkbenchService;
let source: Sessions;
const thread = '12345678-1234-1234-1234-123456789abc';

class Sessions implements WorkbenchSessionSource {
  rows = new Map<string, { name: string; cwd: string; preset: 'zsh' | 'codex'; identity: string; tag?: string; resume?: ResumeDescriptor; launchResume?: ResumeDescriptor }>();
  failure = '';
  async list() {
    return [...this.rows.values()].map((r) => ({ name: r.name, path: r.cwd, command: r.preset, activityTs: 0, attached: 0, bell: false, title: '' }));
  }
  async describeSaved(name: string) {
    const row = this.rows.get(name);
    if (!row) throw new Error('session missing');
    return { ...row, resume: row.launchResume ?? row.resume };
  }
  async startSaved(req: Parameters<WorkbenchSessionSource['startSaved']>[0]) {
    if (req.name === this.failure) throw new Error('launcher unavailable');
    if (req.reuseTagged !== false) for (const row of this.rows.values()) if (row.tag === req.tag) return { name: row.name, reused: true };
    let name = req.name;
    let suffix = 0;
    while (this.rows.has(name)) name = req.name + ++suffix;
    this.rows.set(name, { name, cwd: path.resolve(req.root, req.subpath), preset: req.preset as 'codex' | 'zsh', identity: `new:${name}`, tag: req.tag, resume: req.resume });
    return { name, reused: false };
  }
}

function create(over: { reviews?: WorkbenchReviews } = {}) {
  return new WorkbenchService({
    dataDir: path.join(dir, 'data'), roots: [root], sessions: source,
    locateResume: async (name) => source.rows.get(name)?.resume,
    refreshMs: 0, ...over,
  });
}
function success<T extends WorkbenchResult>(r: T): Exclude<T, { ok: false }> {
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) throw new Error(r.detail);
  return r as Exclude<T, { ok: false }>;
}
async function project(name = 'App') {
  const r = success(await service.handle({ action: 'project-save', project: { name, root, path: 'app', goal: 'Ship' } }));
  if (r.action !== 'project-save') throw new Error('unexpected result');
  return r.project;
}
async function workspace(names = ['agent']) {
  const r = success(await service.handle({ action: 'workspace-save', workspace: {
    name: 'Morning', entries: names.map((session, i) => ({ id: `e${i}`, session })),
    layout: { mode: 'split', order: names.map((_, i) => `e${i}`), active: 'e0', views: Object.fromEntries(names.map((_, i) => [`e${i}`, 'chat'])), panes: names.map((_, i) => `e${i}`) },
  } }));
  if (r.action !== 'workspace-save') throw new Error('unexpected result');
  return r.workspace;
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-workbench-'));
  root = path.join(dir, 'projects');
  await fsp.mkdir(path.join(root, 'app', 'nested'), { recursive: true });
  source = new Sessions();
  source.rows.set('agent', { name: 'agent', cwd: path.join(root, 'app', 'nested'), preset: 'codex', identity: 'original:1', resume: { provider: 'codex', id: thread } });
  service = create();
});
afterEach(async () => {
  service.stop();
  await fsp.rm(dir, { recursive: true, force: true });
});

describe('workbench persistence and revisions', () => {
  it('persists project/task edits privately and rejects the stale concurrent edit', async () => {
    const p = await project();
    const [a, b] = await Promise.all([
      service.handle({ action: 'project-save', project: { ...p, name: 'one' } }),
      service.handle({ action: 'project-save', project: { ...p, name: 'two' } }),
    ]);
    expect(a).toMatchObject({ ok: true, project: { revision: 2, name: 'one' } });
    expect(b).toMatchObject({ ok: false, reason: 'conflict' });
    const next = create();
    const list = success(await next.handle({ action: 'list' }));
    expect(list).toMatchObject({ projects: [{ name: 'one', revision: 2 }] });
    expect((await fsp.stat(path.join(dir, 'data', 'workbench'))).mode & 0o777).toBe(0o700);
    expect((await fsp.stat(path.join(dir, 'data', 'workbench', 'state.json'))).mode & 0o777).toBe(0o600);
    expect(await fsp.readdir(path.join(dir, 'data', 'workbench'))).toEqual(['state.json']);
    next.stop();
  });
  it('does not overwrite unreadable state with an empty store', async () => {
    await project();
    const file = path.join(dir, 'data', 'workbench', 'state.json');
    await fsp.writeFile(file, '{broken');
    expect(await service.handle({ action: 'project-save', project: { name: 'Lost', root, path: 'app' } })).toMatchObject({ ok: false, reason: 'storage' });
    expect(await fsp.readFile(file, 'utf8')).toBe('{broken');
  });
  it('rejects traversal, symlink escapes, malformed layouts, and invalid resume injection', async () => {
    await fsp.symlink(dir, path.join(root, 'outside'));
    for (const subpath of ['../', '/tmp', 'outside', 'app/../../']) {
      expect(await service.handle({ action: 'project-save', project: { name: 'No', root, path: subpath } })).toMatchObject({ ok: false, reason: 'invalid' });
    }
    expect(await service.handle({ action: 'workspace-save', workspace: { name: 'No', entries: [{ id: 'a', session: 'agent' }], layout: { mode: 'split', order: ['a'], active: 'other', views: { a: 'chat' } } } })).toMatchObject({ ok: false, reason: 'invalid' });
    const ws = await workspace();
    expect(ws.entries[0]).toMatchObject({ path: 'app/nested', preset: 'codex', resume: { id: thread } });
  });
  it('rejects missing revision and project/task identity mismatches before review callbacks', async () => {
    const p = await project();
    expect(await service.handle({ action: 'project-save', project: { id: p.id, name: 'Overwrite', root, path: 'app' } })).toMatchObject({ ok: false, reason: 'invalid' });
    const t = success(await service.handle({ action: 'task-save', projectId: p.id, task: { title: 'One' } }));
    if (t.action !== 'task-save') throw new Error('result');
    const other = await project('Other');
    expect(await service.handle({ action: 'task-review', projectId: other.id, taskId: t.task.id })).toMatchObject({ ok: false, reason: 'not-found' });
  });
});

describe('saved workspace restore', () => {
  it('reuses the exact live session and reconstructs a missing session with its exact resume and layout', async () => {
    const ws = await workspace();
    expect(await service.handle({ action: 'workspace-inspect', workspaceId: ws.id })).toMatchObject({ inspection: { entries: [{ entryId: 'e0', status: 'running', actualSession: 'agent' }] } });
    source.rows.delete('agent');
    expect(await service.handle({ action: 'workspace-inspect', workspaceId: ws.id })).toMatchObject({ inspection: { entries: [{ status: 'resume', resume: { id: thread } }] } });
    const result = await service.handle({ action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision });
    expect(result).toMatchObject({ restore: { mapping: { e0: 'agent' }, entries: [{ status: 'resumed' }], layout: ws.layout } });
    expect(source.rows.get('agent')?.resume).toEqual({ provider: 'codex', id: thread });
    expect(source.rows.get('agent')?.cwd).toBe(path.join(root, 'app', 'nested'));
  });
  it('does not attach a same-name different conversation, and repeated concurrent restore does not duplicate', async () => {
    const ws = await workspace();
    source.rows.set('agent', { ...source.rows.get('agent')!, identity: 'someone-else', resume: { provider: 'codex', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } });
    const request = { action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision };
    const results = await Promise.all([service.handle(request), service.handle(request)]);
    expect(results[0]).toMatchObject({ restore: { mapping: { e0: 'agent1' } } });
    expect(results[1]).toMatchObject({ restore: { mapping: { e0: 'agent1' }, entries: [{ status: 'reused' }] } });
    expect(source.rows.size).toBe(2);
  });
  it('keeps partial success and requires explicit permission for fresh agent sessions', async () => {
    source.rows.set('shell', { name: 'shell', cwd: path.join(root, 'app'), preset: 'zsh', identity: 'original:2' });
    source.rows.set('fresh', { name: 'fresh', cwd: path.join(root, 'app'), preset: 'codex', identity: 'original:3' });
    const ws = await workspace(['agent', 'shell', 'fresh']);
    source.rows.clear();
    source.failure = 'shell';
    const result = await service.handle({ action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision });
    expect(result).toMatchObject({ restore: { mapping: { e0: 'agent' }, entries: [{ status: 'resumed' }, { status: 'failed' }, { status: 'failed' }] } });
    expect(source.rows.size).toBe(1);
    source.failure = '';
    expect(await service.handle({ action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision, allowFresh: true })).toMatchObject({ restore: { entries: [{ status: 'reused' }, { status: 'created' }, { status: 'created' }] } });
    expect(source.rows.size).toBe(3);
  });
  it('refreshes a captured resume only for the original live generation', async () => {
    source.rows.get('agent')!.resume = undefined;
    const ws = await workspace();
    source.rows.get('agent')!.resume = { provider: 'codex', id: thread };
    await service.refreshResumes();
    expect(await service.handle({ action: 'list' })).toMatchObject({ workspaces: [{ revision: 2, entries: [{ resume: { id: thread } }] }] });
    source.rows.set('agent', { ...source.rows.get('agent')!, identity: 'new:outsider', resume: { provider: 'codex', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' } });
    await service.refreshResumes();
    expect(await service.handle({ action: 'list' })).toMatchObject({ workspaces: [{ id: ws.id, revision: 2, entries: [{ resume: { id: thread } }] }] });
  });
  it('does not mistake a stable launch tag for the current conversation when the live ID changed', async () => {
    const ws = await workspace();
    source.rows.clear();
    const request = { action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision };
    await service.handle(request);
    const row = source.rows.get('agent')!;
    row.launchResume = row.resume;
    row.resume = { provider: 'codex', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
    expect(await service.handle(request)).toMatchObject({ restore: { mapping: { e0: 'agent1' }, entries: [{ status: 'resumed' }] } });
    expect(source.rows.get('agent')!.resume.id).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  });
  it('does not replace a saved conversation when the same live process starts a new thread', async () => {
    const ws = await workspace();
    source.rows.get('agent')!.resume = { provider: 'codex', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' };
    await service.refreshResumes();
    expect(await service.handle({ action: 'list' })).toMatchObject({ workspaces: [{ id: ws.id, revision: 1, entries: [{ resume: { id: thread } }] }] });
  });
  it('does not trust a copied launch resume tag after pane generation changes without a live transcript', async () => {
    const ws = await workspace(); source.rows.clear();
    const request = { action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision };
    await service.handle(request);
    const row = source.rows.get('agent')!;
    row.launchResume = row.resume; row.resume = undefined; row.identity = 'respawned';
    expect(await service.handle({ action: 'workspace-inspect', workspaceId: ws.id })).toMatchObject({ inspection: { entries: [{ status: 'resume' }] } });
    expect(await service.handle(request)).toMatchObject({ restore: { mapping: { e0: 'agent1' }, entries: [{ status: 'resumed' }] } });
  });
  it('rejects saving when a same-name session is replaced during transcript resolution', async () => {
    service.stop();
    service = new WorkbenchService({ dataDir: path.join(dir, 'data'), roots: [root], sessions: source, refreshMs: 0,
      locateResume: async (name) => { source.rows.get(name)!.identity = 'replacement'; return { provider: 'codex', id: thread }; },
    });
    expect(await service.handle({ action: 'workspace-save', workspace: { name: 'Race', entries: [{ id: 'e0', session: 'agent' }], layout: { mode: 'single', order: ['e0'], active: 'e0', views: { e0: 'chat' } } } })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await service.handle({ action: 'list' })).toMatchObject({ workspaces: [] });
  });
});

describe('task review binding', () => {
  it('captures before doing, persists the private baseline, and binds review to the stored project', async () => {
    let captured = '';
    service.stop();
    service = create({ reviews: {
      capture: async (p) => { captured = p.id; return 'baseline-1'; },
      files: async (id, p) => ({ baselineId: `${id}:${p.id}`, createdAt: 1, files: [] }),
      diff: async (_id, _p, file) => ({ file, patch: '+new' }),
    } });
    const p = await project();
    const saved = success(await service.handle({ action: 'task-save', projectId: p.id, task: { title: 'Implement', description: 'Detail' } }));
    if (saved.action !== 'task-save') throw new Error('result');
    const started = await service.handle({ action: 'task-start', projectId: p.id, taskId: saved.task.id, revision: 1 });
    expect(started).toMatchObject({ task: { status: 'doing', hasBaseline: true, revision: 2 } });
    expect(JSON.stringify(started)).not.toContain('baseline-1');
    expect(captured).toBe(p.id);
    expect(await service.handle({ action: 'task-review', projectId: p.id, taskId: saved.task.id, baselineId: 'attacker' })).toMatchObject({ review: { baselineId: `baseline-1:${p.id}` } });
  });
  it('does not move a task to doing if baseline capture fails', async () => {
    service.stop();
    service = create({ reviews: { capture: async () => { throw new Error('not a repository'); }, files: async () => { throw new Error('unused'); }, diff: async () => { throw new Error('unused'); } } });
    const p = await project();
    const t = success(await service.handle({ action: 'task-save', projectId: p.id, task: { title: 'Test' } }));
    if (t.action !== 'task-save') throw new Error('result');
    expect(await service.handle({ action: 'task-start', projectId: p.id, taskId: t.task.id, revision: 1 })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await service.handle({ action: 'list' })).toMatchObject({ tasks: [{ status: 'todo', revision: 1, hasBaseline: false }] });
  });
});

describe('automatic power-loss checkpoint', () => {
  const status = async () => {
    const r = success(await service.handle({ action: 'autosave-status' }));
    if (r.action !== 'autosave-status') throw new Error('unexpected result');
    return r.autosave;
  };
  const restart = async () => { service.stop(); service = create(); await service.checkpoint(); };
  it('keeps the pre-crash layout across empty starts and new sessions; partial retries reuse successes', async () => {
    source.rows.set('shell', { name: 'shell', cwd: root, preset: 'zsh', identity: 'shell:1' });
    await service.checkpoint();
    expect(await service.handle({ action: 'autosave-layout', order: ['shell', 'agent'], active: 'agent', panes: ['agent', 'shell'], views: { shell: 'files', agent: 'chat' } })).toMatchObject({ ok: true });
    source.rows.clear();
    await restart();
    const copy = (await status()).recovery!;
    expect(copy.count).toBe(2);
    source.rows.set('other', { name: 'other', cwd: root, preset: 'zsh', identity: 'other:1' });
    await service.checkpoint();
    expect(await service.handle({ action: 'autosave-layout', order: [] })).toMatchObject({ ok: false });
    await restart();
    expect((await status()).recovery).toEqual(copy);
    const target = { workspaceId: copy.id, revision: copy.revision };
    source.failure = 'shell';
    expect(await service.handle({ ...target, action: 'autosave-restore' })).toMatchObject({ restore: { entries: [{ status: 'resumed' }, { status: 'failed' }] } });
    source.failure = '';
    const result = success(await service.handle({ ...target, action: 'autosave-restore' }));
    if (result.action !== 'autosave-restore') throw new Error('unexpected result');
    const { layout, mapping } = result.restore;
    expect(layout.order.map(id => mapping[id])).toEqual(['shell', 'agent']);
    expect(layout.panes!.map(id => mapping[id])).toEqual(['agent', 'shell']);
    expect(mapping[layout.active]).toBe('agent');
    expect(result.restore.entries.map(e => e.status)).toEqual(['reused', 'created']);
    expect((await status()).recovery).toBeUndefined();
    expect((await status()).current?.count).toBe(3);
  });
  it('updates conversation IDs, preserves previous successful records on transient capture errors and reports list failure', async () => {
    await service.checkpoint();
    const next = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    source.rows.get('agent')!.resume = { provider: 'codex', id: next };
    await service.checkpoint();
    source.rows.get('agent')!.resume = undefined;
    await service.checkpoint();
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async () => { throw new Error('busy'); };
    await service.checkpoint();
    expect((await status()).current!.issues).toContainEqual(expect.objectContaining({ session: 'agent' }));
    const list = source.list.bind(source);
    source.list = async () => { throw new Error('tmux busy'); };
    await expect(service.checkpoint()).rejects.toThrow('tmux busy');
    expect((await status()).error).toContain('tmux busy');
    source.list = list; source.describeSaved = describe; source.rows.clear();
    await restart();
    const copy = (await status()).recovery!;
    expect(await service.handle({ action: 'autosave-inspect', workspaceId: copy.id, revision: copy.revision })).toMatchObject({ inspection: { entries: [{ status: 'resume', resume: { id: next } }] } });
    expect(await service.handle({ action: 'workspace-delete', workspaceId: copy.id, revision: copy.revision })).toMatchObject({ ok: false, reason: 'not-found' });
  });
  it('does not resurrect intentional closures; unknown processes restore only a shell with a warning', async () => {
    source.rows.set('vim', { name: 'vim', cwd: root, preset: undefined!, identity: 'vim:1' });
    await service.checkpoint();
    source.rows.delete('agent');
    await service.checkpoint({ type: 'kill', name: 'agent', identity: 'original:1' });
    expect((await status()).current?.issues).toContainEqual(expect.objectContaining({ session: 'vim' }));
    source.rows.clear();
    await restart();
    const copy = (await status()).recovery!;
    expect(copy.count).toBe(1);
    expect(await service.handle({ action: 'autosave-restore', workspaceId: copy.id, revision: copy.revision })).toMatchObject({ restore: { entries: [{ status: 'created', session: 'vim', detail: expect.any(String) }] } });
    expect(source.rows.get('vim')?.preset).toBe('zsh');
  });
  it('restores two distinct sessions even when they refer to the same conversation', async () => {
    source.rows.set('other', {...source.rows.get('agent')!, name:'other', identity:'second'});
    await service.checkpoint(); source.rows.clear(); await restart();
    const copy = (await status()).recovery!;
    const result = success(await service.handle({action:'autosave-restore', workspaceId:copy.id,revision:copy.revision}));
    if (result.action !== 'autosave-restore') throw new Error('unexpected result');
    expect(result.restore.entries.map(e=>e.session)).toEqual(['agent','other']);
    expect(source.rows.size).toBe(2);
  });
  it('reuses a still-running unsupported program instead of starting another shell', async () => {
    source.rows.set('editor', {name:'editor',cwd:root,preset:undefined!,identity:'editor'});
    await service.checkpoint();
    const current = (await status()).current!;
    const result = success(await service.handle({action:'autosave-restore',workspaceId:current.id,revision:current.revision}));
    if (result.action !== 'autosave-restore') throw new Error('unexpected result');
    expect(result.restore.entries[1]).toMatchObject({session:'editor',status:'reused'});
  });
  it('keeps both generations across two power losses, including reused session names', async () => {
    await service.checkpoint();
    source.rows.clear(); await restart();
    const a = (await status()).recovery!;
    source.rows.set('agent', { name:'agent', cwd: root, preset:'zsh', identity:'second' });
    source.rows.set('later', { name:'later', cwd: root, preset:'zsh', identity:'third' });
    await service.checkpoint(); source.rows.clear(); await restart();
    const both = (await status()).recovery!;
    expect(both).toMatchObject({id:a.id,count:3});
    await restart();
    expect((await status()).recovery).toEqual(both);
    const restored = success(await service.handle({action:'autosave-restore',workspaceId:both.id,revision:both.revision}));
    if (restored.action !== 'autosave-restore') throw new Error('unexpected action');
    expect(restored.restore.entries.map(e=>e.status)).toEqual(['resumed','created','created']);
    expect(source.rows.size).toBe(3);
  });
  it('does not corrupt a useful checkpoint on an unsupported long tmux name or write failure', async () => {
    await service.checkpoint();
    const name = 'x'.repeat(300);
    source.rows.set(name, { name, cwd: root, preset:'zsh', identity:'long' });
    await service.checkpoint();
    expect((await status()).current?.issues[0]?.detail).toMatch(/name/i);
    const file = path.join(dir, 'data', 'workbench', 'state.json');
    const saved = await fsp.readFile(file, 'utf8');
    // Отказ rename после fsync временного файла оставляет старый снимок целым.
    const rename = vi.spyOn(fsp,'rename').mockRejectedValueOnce(new Error('disk full'));
    try {
      source.rows.delete(name); await expect(service.checkpoint()).rejects.toThrow('disk full');
      expect((await status()).error).toContain('disk full');
      expect(await fsp.readFile(file,'utf8')).toEqual(saved);
    } finally { rename.mockRestore(); }
  });
  it('removes a confirmed kill when a concurrent poll already protected the last session', async () => {
    await service.checkpoint(); source.rows.clear();
    await service.checkpoint();
    expect((await status()).recovery?.count).toBe(1);
    await service.checkpoint({type:'kill',name:'agent',identity:'original:1'});
    expect((await status()).recovery).toBeUndefined();
    await restart(); expect((await status()).recovery).toBeUndefined();
  });
  const rpcTarget = (copy: { id: string; revision: number }) => ({ workspaceId: copy.id, revision: copy.revision });
  const shell = (name: string, identity: string, cwd = root) => ({ name, identity, cwd, preset: 'zsh' as const });
  it('protects the current snapshot before a partial restore, including after restarting the service', async () => {
    source.rows.set('B', shell('B', 'original:B'));
    await service.checkpoint();
    const original = (await status()).current!;
    source.rows.clear();
    source.failure = 'B';
    const partial = await service.handle({ action: 'autosave-restore', ...rpcTarget(original) });
    expect(partial).toMatchObject({ restore: { entries: [{ status: 'resumed', session: 'agent' }, { status: 'failed', session: 'B' }] } });
    await restart();
    const recovery = (await status()).recovery!;
    expect(recovery).toMatchObject({ id: original.id, count: 2 });
    source.failure = '';
    expect(await service.handle({ action: 'autosave-restore', ...rpcTarget(recovery) })).toMatchObject({ restore: { entries: [{ status: 'reused', session: 'agent' }, { status: 'created', session: 'B' }] } });
    await restart();
    expect((await status()).recovery).toBeUndefined();
  });
  it('defers an unverifiable previous success and still restores unrelated sessions', async () => {
    source.rows.set('B', shell('B', 'original:B'));
    await service.checkpoint();
    source.rows.clear();
    await restart();
    const req = { action: 'autosave-restore', ...rpcTarget((await status()).recovery!) };
    source.failure = 'B';
    await service.handle(req);
    source.failure = '';
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async (name) => {
      if (name === 'agent') throw new Error('temporary describe failure');
      return describe(name);
    };
    const retry = await service.handle(req);
    expect(retry).toMatchObject({ restore: { entries: [{ status: 'failed', session: 'agent' }, { status: 'created', session: 'B' }] } });
    expect([...source.rows.keys()]).toEqual(['agent', 'B']);
    await restart();
    source.describeSaved = describe;
    expect(await service.handle({ ...req, ...rpcTarget((await status()).recovery!) })).toMatchObject({ restore: { entries: [{ status: 'reused' }, { status: 'reused' }] } });
    expect((await status()).recovery).toBeUndefined();
  });
  it.each([true, false])('protects an unverified old generation after a later lookup, intermediate restart %s', async (reopen) => {
    await service.checkpoint();
    source.rows.set('agent', shell('agent', 'new:A'));
    source.rows.set('B', shell('B', 'new:B'));
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async (name) => {
      if (name === 'agent') throw new Error('tmux busy');
      return describe(name);
    };
    await restart();
    source.describeSaved = describe;
    if (reopen)
      await restart();
    else
      await service.checkpoint();
    await restart();
    const recovery = (await status()).recovery!;
    expect(recovery).toBeDefined();
    const inspection = await service.handle({ action: 'autosave-inspect', ...rpcTarget(recovery) });
    if (!inspection.ok || inspection.action !== 'autosave-inspect')
      throw new Error('no inspection');
    expect(inspection.inspection.entries).toContainEqual(expect.objectContaining({ session: 'agent', resume: { provider: 'codex', id: thread } }));
    expect(await service.handle({ action: 'autosave-restore', ...rpcTarget(recovery) })).toMatchObject({ ok: true });
    expect([...source.rows.values()].some(row => row.resume?.id === thread)).toBe(true);
  });
  it('keeps an unavailable old generation separate from a valid new same-name generation across two crashes', async () => {
    source.rows.clear();
    source.rows.set('same', shell('same', 'old', dir));
    await service.checkpoint();
    source.rows.clear();
    await restart();
    source.rows.set('same', shell('same', 'new'));
    await service.checkpoint();
    source.rows.clear();
    await restart();
    await restart();
    const copy = (await status()).recovery!;
    expect(copy.count).toBe(2);
    const target = rpcTarget(copy);
    const inspection = success(await service.handle({ action: 'autosave-inspect', ...target }));
    if (inspection.action !== 'autosave-inspect')
      throw new Error('bad inspection');
    expect(inspection.inspection.entries.map(e => e.status).sort()).toEqual(['fresh', 'unavailable']);
    expect(new Set(inspection.inspection.entries.map(e => e.entryId)).size).toBe(2);
    expect(await service.handle({ action: 'autosave-restore', ...target })).toMatchObject({ restore: { entries: [{ status: 'created' }, { status: 'failed' }] } });
    await restart();
    expect((await status()).recovery?.count).toBe(2);
    expect(await service.handle({ action: 'autosave-restore', ...target })).toMatchObject({ restore: { entries: [{ status: 'reused' }, { status: 'failed' }] } });
  });
  it('can retry a shell whose name was persisted while its first post-launch identity lookup failed', async () => {
    source.rows.clear();
    source.rows.set('A', shell('A', 'old:A'));
    source.rows.set('B', shell('B', 'old:B'));
    await service.checkpoint();
    source.rows.clear();
    await restart();
    source.failure = 'B';
    const req = { action: 'autosave-restore', ...rpcTarget((await status()).recovery!) };
    const describe = source.describeSaved.bind(source);
    let rejectNext = true;
    source.describeSaved = async (name) => {
      if (name === 'A' && rejectNext) {
        rejectNext = false;
        throw new Error('temporarily busy');
      }
      return describe(name);
    };
    expect(await service.handle(req)).toMatchObject({ restore: { entries: [{ status: 'created' }, { status: 'failed' }] } });
    source.describeSaved = describe;
    source.failure = '';
    await restart();
    expect(await service.handle(req)).toMatchObject({ restore: { entries: [{ status: 'reused', session: 'A' }, { status: 'created', session: 'B' }] } });
    expect(source.rows.size).toBe(2);
  });
  it('reads older autosave files without issue IDs and exposes stable independent inspection IDs', async () => {
    source.rows.clear();
    source.rows.set('missing', shell('missing', 'before', dir));
    await service.checkpoint();
    source.rows.clear();
    await restart();
    const file = path.join(dir, 'data', 'workbench', 'state.json');
    const prior = JSON.parse(await fsp.readFile(file, 'utf8'));
    for (const issue of prior.recovery.issues)
      delete issue.entryId;
    await fsp.writeFile(file, JSON.stringify(prior));
    await restart();
    const req = { action: 'autosave-inspect', ...rpcTarget((await status()).recovery!) };
    const first = success(await service.handle(req));
    await restart();
    expect(await service.handle(req)).toEqual(first);
    if (first.action !== 'autosave-inspect')
      throw new Error('inspection missing');
    expect(first.inspection.entries).toMatchObject([{ session: 'missing', status: 'unavailable', entryId: expect.any(String) }]);
  });
  it('keeps an unavailable session when a reboot has already reused its name before the first checkpoint', async () => {
    source.rows.clear();
    source.rows.set('same', shell('same', 'outside', dir));
    await service.checkpoint();
    source.rows.set('same', shell('same', 'inside'));
    await restart();
    expect((await status()).recovery).toMatchObject({ count: 1, issues: [{ session: 'same' }] });
    source.rows.clear();
    await restart();
    const recovery = (await status()).recovery!;
    expect(recovery.count).toBe(2);
    expect(await service.handle({ action: 'autosave-restore', ...rpcTarget(recovery) })).toMatchObject({ restore: { entries: [{ status: 'created' }, { status: 'failed' }] } });
  });
  it('keeps the old conversation when the owner closes its unverified same-name replacement', async () => {
    await service.checkpoint();
    source.rows.set('agent', shell('agent', 'new:A'));
    source.rows.set('B', shell('B', 'new:B'));
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async name => {
      if (name === 'agent') throw new Error('not verified yet');
      return describe(name);
    };
    await restart();
    source.describeSaved = describe;
    source.rows.delete('agent');
    await service.checkpoint({ type: 'kill', name: 'agent', identity: 'new:A' });
    await restart();
    const copy = (await status()).recovery!;
    expect(copy).toBeDefined();
    await service.handle({ action: 'autosave-restore', ...rpcTarget(copy) });
    expect(source.rows.get('agent')?.resume?.id).toBe(thread);
    expect(source.rows.size).toBe(2);
  });
  it.each([true, false])('reuses a renamed recovery session with matching generation (rename event %s)', async (event) => {
    source.rows.clear();
    source.rows.set('A', shell('A','original:A'));
    source.rows.set('B', shell('B','original:B'));
    await service.checkpoint();
    source.rows.clear(); await restart();
    const copy = (await status()).recovery!;
    const restore = { action: 'autosave-restore', ...rpcTarget(copy) };
    source.failure = 'B'; await service.handle(restore);
    const row = source.rows.get('A')!;
    source.rows.delete('A'); source.rows.set('C',{...row, name:'C'});
    if (event) await service.checkpoint({ type:'rename', name:'A', newName:'C', identity:row.identity });
    await restart(); source.failure = '';
    const result = success(await service.handle({ ...restore, ...rpcTarget((await status()).recovery!) }));
    if (result.action !== 'autosave-restore') throw new Error('bad restore');
    expect(result.restore.entries).toMatchObject([{status:'reused',session:'C'},{status:'created',session:'B'}]);
    expect(result.restore.mapping[result.restore.layout.order[0]]).toBe('C');
    expect(source.rows.size).toBe(2);
  });
  it('removes the renamed recovered generation on explicit close before a partial retry', async () => {
    source.rows.set('B',shell('B','original:B')); await service.checkpoint();
    source.rows.clear(); await restart(); source.failure = 'B';
    await service.handle({ action: 'autosave-restore', ...rpcTarget((await status()).recovery!) });
    const row = source.rows.get('agent')!;
    source.rows.delete('agent'); source.rows.set('C',{...row, name:'C'});
    await service.checkpoint({type:'rename', name:'agent', newName:'C', identity:row.identity});
    await restart();
    source.rows.delete('C'); await service.checkpoint({type:'kill',name:'C',identity:row.identity});
    await restart();
    const remaining = (await status()).recovery!;
    expect(remaining.count).toBe(1);
    source.failure = '';
    expect(await service.handle({action:'autosave-restore', ...rpcTarget(remaining)})).toMatchObject({restore:{entries:[{session:'B',status:'created'}]}});
  });
  it('confirms a temporarily unreadable post-launch identity before another crash without adding a third entry', async () => {
    source.rows.clear(); source.rows.set('A',shell('A','original:A')); source.rows.set('B',shell('B','original:B'));
    await service.checkpoint(); source.rows.clear(); await restart(); source.failure = 'B';
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async name => {
      if (name === 'A' && source.rows.has(name)) {
        source.describeSaved = describe;
        throw new Error('immediate post-launch read failed');
      }
      return describe(name);
    };
    expect(await service.handle({action:'autosave-restore',...rpcTarget((await status()).recovery!)})).toMatchObject({restore:{entries:[{status:'created'},{status:'failed'}]}});
    source.rows.clear(); await restart(); await restart();
    const next = (await status()).recovery!;
    expect(next.count).toBe(2);
    source.failure = '';
    expect(await service.handle({action:'autosave-restore',...rpcTarget(next)})).toMatchObject({restore:{entries:[{session:'A',status:'created'},{session:'B',status:'created'}]}});
    expect(source.rows.size).toBe(2);
  });
  it('preserves a saved generation when a successful kill identifies a different same-name generation between polls', async () => {
    source.rows.set('B', shell('B', 'still-live'));
    await service.checkpoint();
    source.rows.delete('agent');
    await service.checkpoint({ type:'kill', name:'agent', identity:'other:A' });
    await restart();
    const copy = (await status()).recovery!;
    expect(copy).toBeDefined();
    expect(await service.handle({action:'autosave-restore',...rpcTarget(copy)})).toMatchObject({restore:{entries:[{status:'resumed'},{status:'reused'}]}});
  });
  it.each([false, true])('defers an unreadable renamed session when its old name is occupied = %s', async (occupied) => {
    source.rows.set('B', shell('B', 'original:B'));
    await service.checkpoint();
    source.rows.clear(); await restart(); source.failure = 'B';
    const req = { action: 'autosave-restore', ...rpcTarget((await status()).recovery!) };
    await service.handle(req);
    const row = source.rows.get('agent')!;
    source.rows.delete('agent'); source.rows.set('other', {...row, name:'other'});
    if (occupied) source.rows.set('agent', shell('agent', 'unrelated'));
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async name => {
      if (name === 'other') throw new Error('busy');
      return describe(name);
    };
    source.failure = '';
    expect(await service.handle(req)).toMatchObject({ restore: { entries:[{status:'failed'},{status:'created',session:'B'}] } });
    source.describeSaved = describe;
    await restart();
    expect(await service.handle({...req,...rpcTarget((await status()).recovery!)})).toMatchObject({restore:{entries:[{status:'reused',session:'other'},{status:'reused',session:'B'}]}});
    expect(source.rows.size).toBe(occupied ? 3 : 2);
    if (occupied) expect(source.rows.get('agent')?.identity).toBe('unrelated');
  });
  it('treats an intentional close as the same tmux session after switching active panes', async () => {
    source.rows.get('agent')!.identity = '300:$1:100:%1:400';
    await service.checkpoint();
    source.rows.clear();
    await service.checkpoint({ type: 'kill', name: 'agent', identity: '300:$1:100:%2:401' });
    await restart();
    expect(await status()).toEqual({});
  });
  it('preserves a foreign shell separately if it takes the name of an unconfirmed launch', async () => {
    source.rows.clear();
    source.rows.set('A',shell('A','old:A')); source.rows.set('B',shell('B','old:B'));
    await service.checkpoint(); source.rows.clear(); await restart();
    source.failure = 'B';
    const describe = source.describeSaved.bind(source);
    source.describeSaved = async name => {
      if (name === 'A' && source.rows.has(name)) {
        source.rows.set('A', { ...shell('A', 'foreign:A'), tag: 'unrelated' });
        source.describeSaved = describe;
        throw new Error('launch disappeared before verification');
      }
      return describe(name);
    };
    await service.handle({action:'autosave-restore', ...rpcTarget((await status()).recovery!)});
    source.rows.clear(); await restart();
    expect((await status()).recovery?.count).toBe(3);
  });
  it('keeps the logical entry and layout after an active pane change, without copying the old pane conversation', async () => {
    const row = source.rows.get('agent')!;
    row.identity = '300:$1:100:%1:400';
    await service.checkpoint();
    await service.handle({ action: 'autosave-layout', order: ['agent'], active: 'agent', views: { agent: 'repo' } });
    const current = (await status()).current!;
    const first = success(await service.handle({ action: 'autosave-inspect', ...rpcTarget(current) }));
    if (first.action !== 'autosave-inspect') throw new Error('missing inspection');
    const entryId = first.inspection.entries[0].entryId;
    row.identity = '300:$1:100:%2:401';
    row.cwd = root;
    row.resume = undefined;
    row.launchResume = {provider: 'codex', id: thread};
    await service.checkpoint();
    expect((await status()).recovery).toBeUndefined();
    await restart();
    const next = await status();
    expect(next.recovery).toBeUndefined();
    expect(next.current?.id).toBe(current.id);
    const second = success(await service.handle({ action: 'autosave-inspect', ...rpcTarget(next.current!) }));
    if (second.action !== 'autosave-inspect') throw new Error('missing inspection');
    expect(second.inspection.entries).toEqual([{ entryId, session:'agent', status:'running', actualSession:'agent' }]);
    const newId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    row.resume = { provider: 'codex', id: newId };
    await service.checkpoint(); source.rows.clear(); await restart();
    const lost = (await status()).recovery!;
    const restored = success(await service.handle({ action:'autosave-restore', ...rpcTarget(lost) }));
    if (restored.action !== 'autosave-restore') throw new Error('restore failed');
    expect(restored.restore).toMatchObject({ entries:[{ entryId, status:'resumed', session:'agent' }], layout:{ active:entryId, views:{[entryId]:'repo'} } });
    expect([...source.rows.values()]).toMatchObject([{name:'agent', cwd:root, resume:{provider:'codex',id:newId}}]);
  });
  it.each([false, true])('keeps a partially restored shell after a pane change, second power loss %s', async (powerLoss) => {
    source.rows.clear();
    source.rows.set('A', shell('A', 'original:A'));
    source.rows.set('B', shell('B', 'original:B'));
    await service.checkpoint(); source.rows.clear(); await restart();
    const start = source.startSaved.bind(source);
    source.startSaved = async req => {
      const result = await start(req);
      if (req.name === 'A') source.rows.get(result.name)!.identity = '300:$1:100:%1:400';
      return result;
    };
    source.failure = 'B';
    await service.handle({ action:'autosave-restore', ...rpcTarget((await status()).recovery!) });
    source.rows.get('A')!.identity = '300:$1:100:%2:401';
    await service.checkpoint();
    if (powerLoss) { source.rows.clear(); await restart(); }
    const pending = (await status()).recovery!;
    expect(pending.count).toBe(2);
    source.failure = '';
    expect(await service.handle({ action:'autosave-restore', ...rpcTarget(pending) })).toMatchObject({restore:{entries:[{status:powerLoss?'created':'reused',session:'A'},{status:'created',session:'B'}]}});
    expect(source.rows.size).toBe(2);
  });
  it('counts overflow explicitly and keeps the automatic checkpoint separate from manual quotas', async () => {
    for (let n = 0; n < 256; n++) source.rows.set('s'+n, { name: 's'+n, cwd: root, preset: 'zsh', identity: 'shell:'+n });
    await service.checkpoint();
    expect(await status()).toMatchObject({ current: { count: 256, overflow: 1 } });
    expect(await service.handle({ action: 'list' })).toMatchObject({ workspaces: [] });
  });
});

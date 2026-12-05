import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionService } from '../src/sessions.js';
import { WorkbenchService } from '../src/workbench.js';
import { killTmuxServer } from './tmux-socket.js';

describe('saved workspace on isolated tmux', () => {
  const socketName = `termhub-test-workbench-${randomUUID().slice(0, 8)}`;
  let dir: string;
  let sessions: SessionService;
  let workbench: WorkbenchService;
  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-workbench-tmux-'));
    await fsp.mkdir(path.join(dir, 'app', 'nested'), { recursive: true });
    sessions = new SessionService({ roots: [dir], socketName, shell: undefined });
    workbench = new WorkbenchService({ dataDir: path.join(dir, 'data'), roots: [dir], sessions, refreshMs: 0 });
  });
  afterAll(async () => {
    workbench?.stop();
    try { killTmuxServer(socketName); } catch {}
    if (dir) await fsp.rm(dir, { recursive: true, force: true });
  });
  it('restores an exact nested cwd, avoids an unrelated same name, and reuses its stable tmux tag after restart', async () => {
    await sessions.startSaved({ name: 'agent', root: dir, subpath: 'app/nested', preset: 'zsh', tag: 'original' });
    const description = await sessions.describeSaved('agent');
    expect(description.cwd).toBe(await fsp.realpath(path.join(dir, 'app/nested')));
    expect(description.identity).not.toBe('');
    expect(description.tag).toBe('original');
    const result = await workbench.handle({ action: 'workspace-save', workspace: { name: 'Saved', entries: [{ id: 'shell', session: 'agent' }], layout: { mode: 'single', active: 'shell', order: ['shell'], views: { shell: 'term' } } } });
    expect(result.ok).toBe(true);
    if (!result.ok || result.action !== 'workspace-save') throw new Error(JSON.stringify(result));
    const ws = result.workspace;
    await sessions.kill('agent');
    await sessions.startSaved({ name: 'agent', root: dir, subpath: '.', preset: 'zsh', tag: 'unrelated' });
    const request = { action: 'workspace-restore', workspaceId: ws.id, revision: ws.revision };
    expect(await workbench.handle(request)).toMatchObject({ restore: { mapping: { shell: 'agent1' }, entries: [{ status: 'created' }] } });
    workbench.stop();
    workbench = new WorkbenchService({ dataDir: path.join(dir, 'data'), roots: [dir], sessions, refreshMs: 0 });
    expect(await workbench.handle(request)).toMatchObject({ restore: { mapping: { shell: 'agent1' }, entries: [{ status: 'reused' }] } });
    expect((await sessions.list()).map((s) => s.name).sort()).toEqual(['agent', 'agent1']);
    expect((await sessions.describeSaved('agent1')).cwd).toBe(await fsp.realpath(path.join(dir, 'app/nested')));
  });
  it('runs an explicitly stored shell launcher once and never replays its command during ordinary workspace restore', async () => {
    const marker = path.join(dir, 'launched.txt');
    const command = `printf started > '${marker.replaceAll("'", "'\\''")}'; exec /bin/sh`;
    const created = await workbench.handle({ action: 'project-save', project: { name: 'App', root: dir, path: 'app', launchers: [{ id: 'serve', label: 'Server', preset: 'zsh', command }] } });
    if (!created.ok || created.action !== 'project-save') throw new Error(JSON.stringify(created));
    const launch = await workbench.handle({ action: 'run-launch', projectId: created.project.id, launcherId: 'serve', revision: 1 });
    if (!launch.ok || launch.action !== 'run-launch') throw new Error(JSON.stringify(launch));
    await expect.poll(() => fsp.readFile(marker, 'utf8'), { timeout: 3000 }).toBe('started');
    const saved = await workbench.handle({ action: 'workspace-save', workspace: { name: 'Shell', entries: [{ id: 's', session: launch.session }], layout: { mode: 'single', order: ['s'], active: 's', views: { s: 'term' } } } });
    if (!saved.ok || saved.action !== 'workspace-save') throw new Error(JSON.stringify(saved));
    expect(JSON.stringify(saved)).not.toContain(command);
    await sessions.kill(launch.session); await fsp.unlink(marker);
    const restored = await workbench.handle({ action: 'workspace-restore', workspaceId: saved.workspace.id, revision: 1 });
    expect(restored).toMatchObject({ restore: { entries: [{ status: 'created' }] } });
    expect(await fsp.stat(marker).then(() => true, () => false)).toBe(false);
  });
});

it('обновляет снимок при create/rename/kill и переживает потерю изолированного сервера', async () => {
  const socketName = 'termhub-test-checkpoint-' + randomUUID().slice(0, 8);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-autosave-tmux-'));
  const sessions = new SessionService({ roots: [root], socketName });
  const opts = { dataDir: root, roots: [root], sessions, refreshMs: 0 };
  let service = new WorkbenchService(opts);
  try {
    await fsp.mkdir(path.join(root, 'app'));
    await sessions.create({ name: 'one', root, dir: 'app', preset: 'zsh' });
    expect(await service.handle({ action: 'autosave-status' })).toMatchObject({ autosave: { current: { count: 1 } } });
    await sessions.rename('one', 'renamed');
    await sessions.create({ name: 'closed', root, dir: 'app', preset: 'zsh' });
    await sessions.kill('closed');
    service.stop(); killTmuxServer(socketName);
    service = new WorkbenchService(opts); await service.checkpoint();
    const result = await service.handle({ action: 'autosave-status' });
    if (!result.ok || result.action !== 'autosave-status' || !result.autosave.recovery) throw new Error('missing recovery copy');
    const { id, revision } = result.autosave.recovery;
    expect(await service.handle({ action: 'autosave-restore', workspaceId: id, revision })).toMatchObject({ restore: { entries: [{ session: 'renamed', status: 'created' }] } });
    expect((await sessions.list()).map(s => s.name)).toEqual(['renamed']);
  } finally {
    service.stop(); try { killTmuxServer(socketName); } catch {}
    await fsp.rm(root, { recursive: true, force: true });
  }
});

it('сообщает одно поколение tmux при запуске, переименовании и закрытии', async () => {
  const socketName = 'termhub-test-generation-' + randomUUID().slice(0, 8);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-generation-'));
  const sessions = new SessionService({ roots: [root], socketName });
  const seen: { type: string; identity?: string }[] = [];
  const stop = sessions.onChange(async change => { seen.push(change); });
  try {
    const start = await sessions.startSaved({name:'old', root, subpath:'.', preset:'zsh', tag:'workspace:one:two'});
    const identity = (await sessions.describeSaved('old')).identity;
    expect(start).toMatchObject({identity});
    await sessions.rename('old','new');
    await sessions.kill('new');
    expect(seen).toMatchObject([{type:'rename',identity},{type:'kill',identity}]);
  } finally {
    stop(); try { killTmuxServer(socketName); } catch {}
    await fsp.rm(root, {recursive:true,force:true});
  }
});

it('переключает активную панель в живом tmux и восстанавливает ровно её каталог после потери сервера', async () => {
  const socketName = 'termhub-test-active-pane-' + randomUUID().slice(0, 8);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-active-pane-'));
  const sessions = new SessionService({ roots:[root], socketName });
  const options = { roots:[root], sessions, dataDir:root, refreshMs:0 };
  let service = new WorkbenchService(options);
  try {
    const secondDir = path.join(root, 'second');
    await fsp.mkdir(secondDir);
    await sessions.startSaved({name:'work',root,subpath:'.',preset:'zsh',command:'exec /bin/sh',tag:'workspace:initial:entry'});
    await service.checkpoint();
    execFileSync('tmux', ['-L', socketName, 'split-window', '-t', '=work:', '-c', secondDir]);
    await service.checkpoint();
    const active = await service.handle({action:'autosave-status'});
    if (!active.ok || active.action !== 'autosave-status') throw new Error('missing status');
    expect(active.autosave.recovery).toBeUndefined();
    expect(active.autosave.current?.issues).toEqual([]);
    service.stop(); service = new WorkbenchService(options); await service.checkpoint();
    expect(await service.handle({action:'autosave-status'})).toMatchObject({autosave:{current:{count:1}}});
    killTmuxServer(socketName);
    await service.checkpoint();
    const lost = await service.handle({action:'autosave-status'});
    if (!lost.ok || lost.action !== 'autosave-status' || !lost.autosave.recovery) throw new Error('missing recovery');
    expect(await service.handle({action:'autosave-restore',workspaceId:lost.autosave.recovery.id,revision:lost.autosave.recovery.revision})).toMatchObject({restore:{entries:[{session:'work',status:'created'}]}});
    expect((await sessions.describeSaved('work')).cwd).toBe(await fsp.realpath(secondDir));
    expect((await sessions.list()).map(s=>s.name)).toEqual(['work']);
  } finally {
    service.stop(); try { killTmuxServer(socketName); } catch {}
    await fsp.rm(root, {recursive:true,force:true});
  }
});

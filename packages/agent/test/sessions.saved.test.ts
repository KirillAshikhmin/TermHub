import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { SessionService } from '../src/sessions.js';
import { WorkbenchService } from '../src/workbench.js';
import { runTmux } from '../src/tmux-run.js';

vi.mock('../src/tmux-run.js', async (original) => ({ ...await original<object>(), runTmux: vi.fn() }));
const tmux = vi.mocked(runTmux);
let root: string;
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-saved-'));
  await fsp.mkdir(path.join(root, 'app', 'nested'), { recursive: true });
  tmux.mockReset();
  tmux.mockResolvedValue('');
});
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); });

describe('saved session launches', () => {
  it('identifies an explicit shell launcher without copying its current arbitrary process command', async () => {
    const service = new SessionService({ roots: [root], shell: undefined });
    tmux.mockImplementation(async (args) => args[0] === 'list-sessions' ? '$1\tserver\n'
      : `$1\t100\t200\t%1\t300\t${root}\tnode\tlaunch:project:serve\tzsh\t\t\tcommand-hash\n`);
    expect(await service.describeSaved('server')).toMatchObject({ name: 'server', cwd: root, preset: 'zsh', tag: 'launch:project:serve' });
    expect(await service.describeSaved('server')).not.toHaveProperty('command');
  });
  it('resumes the explicit Codex UUID as argv in a nested real directory', async () => {
    const service = new SessionService({ roots: [root], shell: '/bin/zsh', socketName: 'termhub-test-saved' });
    const result = await service.startSaved({ name: 'work', root, subpath: 'app/nested', preset: 'codex', resume: { provider: 'codex', id: '12345678-1234-1234-1234-123456789abc' }, tag: 'workspace:a:b' });
    expect(result).toEqual({ name: 'work', reused: false });
    const launch = tmux.mock.calls.find(([a]) => a[0] === 'new-session')!;
    expect(launch[0].slice(0, 7)).toEqual(['new-session', '-d', '-s', 'work', '-c', await fsp.realpath(path.join(root, 'app/nested')), '/bin/zsh']);
    expect(launch[0]).toContain('resume');
    expect(launch[0]).toContain('12345678-1234-1234-1234-123456789abc');
    expect(launch[0]).toContain('tui.animations=false');
    expect(launch[0]).toContain('--no-alt-screen');
    expect(launch[0]).not.toContain('--last');
    expect(launch[1]).toMatchObject({ socketName: 'termhub-test-saved' });
  });
  it('allows the configured root but rejects parent paths, symlink escapes, and wrong-provider resume before tmux', async () => {
    const service = new SessionService({ roots: [root], shell: undefined });
    await fsp.symlink(os.tmpdir(), path.join(root, 'escape'));
    for (const subpath of ['../', 'escape', '/tmp', 'app/../../']) {
      await expect(service.startSaved({ name: 'work', root, subpath, preset: 'zsh', tag: 'entry' })).rejects.toThrow();
    }
    await expect(service.startSaved({ name: 'work', root, subpath: '.', preset: 'claude', resume: { provider: 'codex', id: '12345678-1234-1234-1234-123456789abc' }, tag: 'entry' })).rejects.toThrow();
    expect(tmux).not.toHaveBeenCalled();
    await expect(service.startSaved({ name: 'work', root, subpath: '.', preset: 'zsh', tag: 'entry' })).resolves.toMatchObject({ name: 'work' });
    await expect(service.create({ name: 'old-public', root, dir: '.', preset: 'zsh' })).rejects.toThrow(/directory/i);
  });
  it('does not interpolate a Claude resume ID or execute a command captured from tmux', async () => {
    const service = new SessionService({ roots: [root], shell: '/bin/bash' });
    await service.startSaved({ name: 'chat', root, subpath: 'app', preset: 'claude', resume: { provider: 'claude', id: '12345678-abcd' }, tag: 'entry' });
    const args = tmux.mock.calls.find(([a]) => a[0] === 'new-session')![0];
    expect(args).toEqual(expect.arrayContaining(['exec "$@"', 'claude', '--resume', '12345678-abcd']));
    tmux.mockClear();
    await expect(service.startSaved({ name: 'chat', root, subpath: 'app', preset: 'claude', resume: { provider: 'claude', id: 'x;touch /tmp/bad' }, tag: 'entry' })).rejects.toThrow();
    expect(tmux).not.toHaveBeenCalled();
  });
  it('activates per-launch hooks only after successful opt-in creation, and cleans failed attempts', async () => {
    const lifecycle: string[] = [];
    const service = new SessionService({ roots: [root], shell: undefined, prepareClaude: async (name) => {
      lifecycle.push(`prepare:${name}`);
      return { args: ['--settings', '{"hooks":{}}'], activate: async () => { lifecycle.push('active'); }, dispose: async () => { lifecycle.push('disposed'); } };
    } });
    tmux.mockImplementation(async (args) => { if (args[0] === 'new-session') lifecycle.push('tmux'); return ''; });
    await service.create({ name: 'optin', root, dir: 'app', preset: 'claude', agentEvents: true });
    expect(lifecycle).toEqual(['prepare:optin', 'tmux', 'active']);
    expect(tmux.mock.calls.find(([a]) => a[0] === 'new-session')![0]).toContain('--settings');
    lifecycle.length = 0;
    tmux.mockRejectedValue(new Error('launch failed'));
    await expect(service.create({ name: 'fail', root, dir: 'app', preset: 'claude', agentEvents: true })).rejects.toThrow('launch failed');
    expect(lifecycle).toEqual(['prepare:fail', 'disposed']);
  });
});

it('autosaves and restores ordinary Claude create with hooks only on the original pane', async () => {
  const resume = { provider: 'claude' as const, id: 'saved-chat-1234' };
  const cwd = path.join(root, 'app');
  const prepare = vi.fn(async () => ({ args: ['--settings', 'test-hooks'] }));
  const sessions = new SessionService({ roots: [root], shell: undefined, prepareClaude: prepare });
  let live = false, pane = 1, launch = 0;
  let owner = '', events = '', tag = '';
  const identity = () => `200:$1:${launch}:%${pane}:${300 + pane}`;
  tmux.mockImplementation(async args => {
    if (args[0] === 'new-session') {
      live = true; launch++; pane = 1;
      owner = args.includes('@termhub_saved_generation') ? identity() : '';
      events = args.includes('@termhub_agent_events') ? '1' : '';
      tag = args.includes('@termhub_workbench_entry') ? args[args.indexOf('@termhub_workbench_entry') + 1] : '';
      return owner;
    }
    if (args[0] === 'list-sessions') return live ? '$1\tchat\n' : '';
    if (args[0] === 'display-message') {
      return ['$1', String(launch), '200', '%' + pane, String(300 + pane), cwd, 'claude', tag, tag ? 'claude' : '', tag ? resume.id : '', events, '', owner].join('\t') + '\n';
    }
    throw new Error('unexpected test tmux command ' + args[0]);
  });
  vi.spyOn(sessions, 'list').mockImplementation(async () => live ? [{ name: 'chat', command: 'claude', path: cwd, activityTs: 0, attached: 0, title: '', bell: false }] : []);
  const options = { dataDir: root, roots: [root], sessions, locateResume: async () => resume, refreshMs: 0 };
  let workbench = new WorkbenchService(options);
  const saved = async () => JSON.parse(await fsp.readFile(path.join(root, 'workbench', 'state.json'), 'utf8')).current.entries[0];
  try {
    await sessions.create({ name: 'chat', root, dir: 'app', preset: 'claude', agentEvents: true });
    expect(await saved()).toMatchObject({ preset: 'claude', agentEvents: true, resume });
    pane = 2; await workbench.checkpoint();
    expect(await saved()).not.toHaveProperty('agentEvents');
    pane = 1; await workbench.checkpoint();
    live = false; workbench.stop(); workbench = new WorkbenchService(options);
    await workbench.checkpoint();
    const status = await workbench.handle({ action: 'autosave-status' });
    if (!status.ok || status.action !== 'autosave-status' || !status.autosave.recovery) throw new Error('missing recovery');
    const { id, revision } = status.autosave.recovery;
    expect(await workbench.handle({ action:'autosave-restore', workspaceId:id, revision })).toMatchObject({ restore: { entries: [{ status:'resumed', session:'chat' }] } });
    expect(prepare).toHaveBeenCalledTimes(2);
    const restored = tmux.mock.calls.filter(([args]) => args[0] === 'new-session')[1][0];
    expect(restored.slice(restored.indexOf('--resume'), restored.indexOf('--resume') + 2)).toEqual(['--resume', resume.id]);
    expect(restored).toContain('test-hooks');
  } finally { workbench.stop(); }
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sessionAct, sessionLive, type LiveSources } from '../src/agent-live.js';
import type { AgentId, NativeAction } from '@termhub/protocol/chat';

const fixture = (name: string, agent = 'codex') => readFileSync(new URL(`./fixtures/screens/${agent}/${name}.txt`, import.meta.url), 'utf8').split('\n');
const plain = (lines: string[]) => lines.map((s) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''));
function fake(start = 'menu-model', agent: AgentId = 'codex') {
  let lines = fixture(start, agent);
  const sent: string[] = [];
  let process = 12;
  let token = 'process-12';
  let react: (key: string) => void = () => {};
  const src: Partial<LiveSources> = {
    capture: async () => ({ lines, pane: 'work:@1.%1', command: agent, process, cols: 120, rows: 40, alt: false }),
    resolve: async () => ({ ok: true, agent, live: true, complete: true, files: ['/tmp/talk.jsonl'] }),
    resumeProcess: async () => token,
    version: async () => ({ version: '0.172.0' }),
    activity: async () => undefined,
    sleep: async () => {},
    send: async (_s, bytes) => { const key = new TextDecoder().decode(bytes); sent.push(key); react(key); },
    paste: async (_s, text) => { sent.push(`paste:${text}`); react(text); },
  };
  return { src, sent, set: (next: string[]) => { lines = next; }, react: (fn: (key: string) => void) => { react = fn; }, restart: () => { token = 'new-process'; }, move: () => { process++; } };
}
async function stamp(f: ReturnType<typeof fake>) {
  const state = await sessionLive('work', f.src);
  if (!state.ok) throw new Error(state.detail);
  expect(state.screen.native?.stamp).toMatch(/^[a-f0-9]{64}$/);
  return state.screen.native!.stamp;
}

describe('native menu actions', () => {
  it.each([['1', 'confirm', '\r'], ['2', 'confirm', '\r'], ['2', 'back', '\x1b']])('trust: selects %s without confirming, then handles %s', async (option, control, key) => {
    const f = fake('menu-trust-live', 'claude');
    const lines = plain(fixture('menu-trust-live', 'claude'));
    f.react(input => {
      if (input === '\x1b[B') f.set(lines.map(line => line.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder')));
      if (input === key) f.set(fixture('idle', 'claude'));
    });
    const original = await stamp(f);
    const picked = await sessionAct('work', { kind: 'native', op: 'select', option, stamp: original }, f.src);
    expect(picked).toMatchObject({ ok: true, screen: { menu: 'trust' } });
    expect(f.sent).toEqual(option === '2' ? ['\x1b[B'] : []);
    if (option === '2') expect(picked.ok && picked.screen.native?.controls[0]?.dangerous).toBe(true);
    const current = await stamp(f);
    const action = { kind: 'native', op: 'control', control, stamp: current } as const;
    const selected = option === '2' ? lines.map(line => line.replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder')) : lines;
    f.set(selected.map(line => line.replace('/home/user/probe', '/home/user/other')));
    const count = f.sent.length;
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sent).toHaveLength(count);
    f.set(selected);
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sent.at(-1)).toBe(key);
  });
  it.each([['1', 'confirm', '\r'], ['2', 'confirm', '\r'], ['3', 'confirm', '\r'], ['3', 'back', '\x1b']])('moves to rate-limit choice %s and waits for %s', async (option, control, key) => {
    const lines = readFileSync(new URL('./fixtures/codex-rate-limit.txt', import.meta.url), 'utf8').split('\n');
    const f = fake('idle');
    let selected = 1;
    const draw = () => f.set(lines.map(line =>
      line.replace(/^[› ] (?=\d\.)/, () => Number(line[2]) === selected ? '› ' : '  ')));
    draw();
    f.react(input => {
      if (input === '\x1b[B') { selected++; draw(); }
      if (input === key) f.set(fixture('idle'));
    });
    const first = await stamp(f);
    expect(f.sent).toEqual([]);
    const picked = await sessionAct('work', { kind: 'native', stamp: first, op: 'select', option }, f.src);
    expect(picked).toMatchObject({ ok: true, screen: { menu: 'model-rate-limit' } });
    const moves = Array(Number(option) - 1).fill('\x1b[B');
    expect(f.sent).toEqual(moves);
    if (moves.length) expect(await sessionAct('work', { kind: 'native', stamp: first, op: 'control', control }, f.src)).toMatchObject({ ok: false, reason: 'stale' });
    expect(await sessionAct('work', { kind: 'native', stamp: await stamp(f), op: 'control', control }, f.src)).toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sent).toEqual([...moves, key]);
  });

  it.each([['continue', '\r'], ['cancel', '\x1b']])('waits for the user to %s the notice after a mode switch', async (control, key) => {
    const lines = readFileSync(new URL('./fixtures/claude-auto-notice.txt', import.meta.url), 'utf8').split('\n');
    const f = fake('idle-plan', 'claude');
    f.react(() => f.set(lines));
    const result = await sessionAct('work', { kind: 'mode', to: 'auto' }, f.src);
    expect(result).toMatchObject({ ok: true, screen: { native: { command: 'notice' } } });
    expect(f.sent).toEqual(['\x1b[Z']);
    const stamp = result.ok && result.screen.native!.stamp;
    if (!stamp) throw Error('missing notice stamp');
    f.set(lines.map(line => line.replace('api.deepseek.com', 'other.example')));
    const action = { kind: 'native', op: 'control', control, stamp } as const;
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sent).toEqual(['\x1b[Z']);
    f.set(lines);
    f.react(() => f.set(fixture('idle-auto', 'claude')));
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sent).toEqual(['\x1b[Z', key]);
  });
  it('focuses a visible model with arrows, and never confirms the choice implicitly', async () => {
    const f = fake();
    const before = await stamp(f);
    f.react((key) => { if (key === '\x1b[B') f.set(plain(fixture('menu-model')).map((s) => s.replace('› 2.', '  2.').replace('  3.', '› 3.'))); });
    const result = await sessionAct('work', { kind: 'native', op: 'select', option: '3', stamp: before }, f.src);
    expect(result.ok).toBe(true);
    expect(f.sent).toEqual(['\x1b[B']);
    if (result.ok) expect(result.screen.native?.entries.find((e) => e.selected)?.key).toBe('3');
  });
  it('rejects stale menus and a changed process before sending any key', async () => {
    for (const change of ['contents', 'process', 'pane-process']) {
      const f = fake();
      const before = await stamp(f);
      if (change === 'contents') f.set(fixture('menu-permissions'));
      if (change === 'process') f.restart();
      if (change === 'pane-process') f.move();
      const result = await sessionAct('work', { kind: 'native', stamp: before, op: 'control', control: 'confirm' }, f.src);
      expect(result.ok).toBe(false);
      expect(f.sent).toEqual([]);
    }
  });
  it('stops navigation when the target list is replaced after the first step', async () => {
    const f = fake();
    const before = await stamp(f);
    f.react(() => f.set(fixture('menu-permissions')));
    const result = await sessionAct('work', { kind: 'native', stamp: before, op: 'select', option: '5' }, f.src);
    expect(result.ok).toBe(false);
    expect(f.sent).toEqual(['\x1b[B']);
  });
  it('does not claim confirmation when the menu never changes', async () => {
    const f = fake();
    const result = await sessionAct('work', { kind: 'native', stamp: await stamp(f), op: 'control', control: 'confirm' }, f.src);
    expect(result.ok).toBe(false);
    expect(f.sent).toEqual(['\r']);
  });
  it('does not accept a control or field that the menu did not advertise', async () => {
    const f = fake();
    const before = await stamp(f);
    for (const op of [{ op: 'control', control: 'stop' }, { op: 'input', text: '/exit' }] as const) {
      const result = await sessionAct('work', { kind: 'native', stamp: before, ...op } as NativeAction, f.src);
      expect(result.ok).toBe(false);
    }
    expect(f.sent).toEqual([]);
  });
  it.each(['timer', 'output'])('does not confirm task Stop from a %s update while it is still running', async (change) => {
    const f = fake('native-tasks-running-detail', 'claude');
    f.react(() => f.set(fixture('native-tasks-running-detail', 'claude').map((line) => change === 'timer'
      ? line.replace('Runtime:  24s', 'Runtime:  25s') : line.replace('No output yet', 'Still working'))));
    const result = await sessionAct('work', { kind: 'native', stamp: await stamp(f), op: 'control', control: 'stop' }, f.src);
    expect(result.ok).toBe(false);
    expect(f.sent).toEqual(['x']);
  });
  it('keeps task elapsed time visible without invalidating a click, and confirms the stopped list', async () => {
    const f = fake('native-tasks-running-detail', 'claude');
    const before = await stamp(f);
    f.set(fixture('native-tasks-running-detail', 'claude').map((line) => line.replace('Runtime:  24s', 'Runtime:  25s')));
    expect(await stamp(f)).toBe(before);
    const live = await sessionLive('work', f.src);
    if (live.ok) expect(live.screen.native?.body).toContain('25s');
    f.react(() => f.set(fixture('native-tasks-stopped', 'claude')));
    expect(await sessionAct('work', { kind: 'native', stamp: before, op: 'control', control: 'stop' }, f.src)).toMatchObject({ ok: true });
    expect(f.sent).toEqual(['x']);
  });
  it.each([false, true])('guards the rewind checkpoint across summary navigation (changed=%s)', async (changed) => {
    const f = fake('native-rewind-summary-selected', 'claude');
    let steps = 0;
    f.react(() => {
      const next = fixture(++steps === 1 ? 'native-rewind-summary-up-selected' : 'native-rewind-never-mind', 'claude');
      f.set(changed ? next.map((line) => line.replace('│ /clear', '│ Different checkpoint')) : next);
    });
    const result = await sessionAct('work', { kind: 'native', stamp: await stamp(f), op: 'select', option: '4' }, f.src);
    expect(result.ok).toBe(!changed);
    expect(f.sent).toEqual(changed ? ['\x1b[B'] : ['\x1b[B', '\x1b[B']);
  });
});

describe('native command lifecycle', () => {
  it.each(['fresh', 'native-new', 'native-clear'])('new conversation is sent once per attempt and recognizes %s', async (fresh) => {
    const f = fake('idle');
    f.react((key) => {
      if (key === '/new') f.set(fixture('input').map((s) => s.replace('hello draft text', '/new')));
      if (key === '\r') f.set(fixture(fresh));
    });
    const action = { kind: 'command', command: 'new', key: `native-command-new-dedup-${fresh}` } as const;
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: true, historyChanged: true });
    expect(await sessionAct('work', action, f.src)).toMatchObject({ ok: true, historyChanged: true });
    expect(f.sent).toEqual(['/new', '\r']);
  });
  it('does not overwrite an existing terminal draft or open menus during work', async () => {
    for (const fixtureName of ['input', 'working']) {
      const f = fake(fixtureName);
      expect(await sessionAct('work', { kind: 'command', command: 'permissions', key: `native-${fixtureName}` }, f.src)).toMatchObject({ ok: false });
      expect(f.sent).toEqual([]);
    }
  });
  it('does not submit a command after the CLI process restarts during typing', async () => {
    const f = fake('idle');
    f.react((key) => {
      if (key === '/model') {
        f.set(fixture('input').map((s) => s.replace('hello draft text', '/model')));
        f.restart();
      }
    });
    const result = await sessionAct('work', { kind: 'command', command: 'model', key: 'native-restart-during-command' }, f.src);
    expect(result.ok).toBe(false);
    expect(f.sent).toEqual(['/model']);
  });
  it('guards the final slash-prompt completion check against a replaced Codex process', async () => {
    const f = fake('idle');
    const capture = f.src.capture!;
    let replaced = false;
    f.src.capture = async (session) => {
      const shot = await capture(session);
      if (!replaced && shot.lines.some((line) => line.includes('/clear'))) {
        replaced = true;
        f.restart();
      }
      return shot;
    };
    f.react((key) => {
      if (key === '/clear') f.set(fixture('input').map((line) => line.replace('hello draft text', '/clear')));
      if (key === '\r') f.set(fixture('native-clear'));
    });
    expect(await sessionAct('work', { kind: 'prompt', text: '/clear', key: 'native-raw-clear-replaced' }, f.src)).toMatchObject({ ok: false });
    expect(f.sent).toEqual(['paste:/clear']);
  });
  it.each(['codex', 'claude'] as const)('does not replace history when %s rejects the new-conversation command', async (agent) => {
    const f = fake('idle', agent);
    const command = agent === 'codex' ? '/new' : '/clear';
    f.react((key) => {
      if (key === command) f.set(fixture('input', agent).map((line) => line.replace('hello draft text', command)));
      if (key === '\r') {
        const fresh = fixture(agent === 'codex' ? 'native-new' : 'native-clear', agent);
        const at = agent === 'codex' ? fresh.findIndex((line) => line.includes('Ask Codex')) : fresh.findIndex((line) => line.includes('❯ /clear')) + 1;
        fresh.splice(at, 0, '  Error: unrecognized command', '');
        f.set(fresh);
      }
    });
    const result = await sessionAct('work', { kind: 'command', command: 'new', key: `native-new-error-${agent}` }, f.src);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty('historyChanged');
    expect(f.sent).toEqual([command, '\r']);
  });
  it('recognizes the measured successful Claude clear screen', async () => {
    const f = fake('idle', 'claude');
    f.react((key) => {
      if (key === '/clear') f.set(fixture('input', 'claude').map((line) => line.replace('hello draft text', '/clear')));
      if (key === '\r') f.set(fixture('native-clear', 'claude'));
    });
    expect(await sessionAct('work', { kind: 'command', command: 'new', key: 'native-claude-clear-success' }, f.src)).toMatchObject({ ok: true, historyChanged: true });
  });
  it('does not send Claude-only commands to Codex', async () => {
    const f = fake('idle');
    expect(await sessionAct('work', { kind: 'command', command: 'rewind', key: 'native-rewind-unavailable' }, f.src)).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(f.sent).toEqual([]);
  });
  it('successful model opening keeps current conversation history', async () => {
    const f = fake('idle');
    f.react((key) => {
      if (key === '/model') f.set(fixture('input').map((s) => s.replace('hello draft text', '/model')));
      if (key === '\r') f.set(fixture('menu-model'));
    });
    const result = await sessionAct('work', { kind: 'command', command: 'model', key: 'native-model-history' }, f.src);
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('historyChanged');
  });
});

describe('native readonly command reports', () => {
  it('returns the status block as a passive native card while the CLI stays idle', async () => {
    const f = fake('idle');
    f.react((key) => {
      if (key === '/status') f.set(fixture('input').map((s) => s.replace('hello draft text', '/status')));
      if (key === '\r') f.set(fixture('native-status'));
    });
    const result = await sessionAct('work', { kind: 'command', command: 'status', key: 'native-status-report' }, f.src);
    expect(result).toMatchObject({ ok: true, screen: { kind: 'idle', native: { command: 'status', report: true } } });
  });
});

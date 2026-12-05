import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionAct, sessionLive } from '../src/agent-live.js';
import { attachTerminal, type TerminalHandle } from '../src/bridge.js';
import { sessionFeed } from '../src/session-feed.js';
import { isSessionEndedError } from '../src/tmux-session.js';
import { killTmuxServer } from './tmux-socket.js';

describe('штатный выход на настоящем изолированном tmux', () => {
  const socketName = `termhub-test-session-ended-${randomUUID().slice(0, 8)}`;
  const tmux = (...args: string[]): string => execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let terminal: TerminalHandle | undefined;
  afterEach(() => { terminal?.dispose(); terminal = undefined; killTmuxServer(socketName); });

  it.each([true, false])('выход оболочки; другая сессия остаётся: %s', async (neighbor) => {
    tmux('new-session', '-d', '-s', 'work', '/bin/sh');
    if (neighbor) tmux('new-session', '-d', '-s', 'next', '/bin/sh');
    // Оболочка без агента — живая сессия, не повод закрывать вкладку.
    expect(await sessionLive('work', { socketName })).toMatchObject({ ok: false, reason: 'no-agent' });
    let exited = false;
    terminal = attachTerminal({
      session: 'work', socketName, cols: 80, rows: 24,
      onData() {}, onBell() {}, onExit() { exited = true; },
    });
    // Дать attach закончить подключение перед выходом дочернего процесса.
    await expect.poll(() => tmux('list-clients', '-t', 'work').trim(), { timeout: 4000 }).not.toBe('');
    tmux('send-keys', '-t', '=work:', 'exit', 'Enter');
    await expect.poll(() => exited, { timeout: 4000 }).toBe(true);
    expect(await sessionFeed('work', {}, { socketName })).toMatchObject({ ok: false, reason: 'session-ended' });
    expect(await sessionLive('work', { socketName })).toMatchObject({ ok: false, reason: 'session-ended' });
    expect(await sessionAct('work', { kind: 'prompt', text: '/exit' }, { socketName }))
      .toMatchObject({ ok: false, reason: 'session-ended' });
    let error: unknown;
    try {
      attachTerminal({ session: 'work', socketName, cols: 80, rows: 24, onData() {}, onBell() {}, onExit() {} });
    } catch (err) { error = err; }
    expect(isSessionEndedError(error)).toBe(true);
    if (neighbor) expect(tmux('list-sessions', '-F', '#{session_name}').trim()).toBe('next');
  });
});

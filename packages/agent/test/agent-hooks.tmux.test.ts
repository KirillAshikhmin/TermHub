// Настоящий helper под настоящей панелью на СВОЁМ сокете. Вместо Claude — Node,
// который посылает безопасный fixture JSON; ни одного задания модели тест не создаёт.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { prepareClaudeHooks, readClaudeActivity } from '../src/agent-hooks.js';
import { killTmuxServer } from './tmux-socket.js';

let dir = '';
let socketName = '';
afterEach(() => {
  if (socketName) killTmuxServer(socketName);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function tmux(args: string[]): string {
  return execFileSync('tmux', ['-L', socketName, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

describe('Claude collector: настоящий tmux/ps и spawned helper', () => {
  it('сохраняет событие только от потомка текущей панели; после пересоздания имя не даёт старому nonce прав', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'termhub-hooks-tmux-'));
    socketName = `termhub-test-hooks-${randomBytes(5).toString('hex')}`;
    mkdirSync(path.join(dir, 'bin'));
    mkdirSync(path.join(dir, 'dist'));
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    copyFileSync(new URL('../bin/agent-hook.js', import.meta.url), path.join(dir, 'bin/agent-hook.js'));
    for (const name of ['agent-hooks', 'tmux-run', 'tmux-session', 'paths']) {
      const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      writeFileSync(path.join(dir, 'dist', `${name}.js`), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    }
    const file = path.join(dir, 'fixture-session.jsonl');
    writeFileSync(file, '{}\n');
    const input = { session_id: 'fixture-session', prompt_id: 'fixture-prompt', transcript_path: file, hook_event_name: 'UserPromptSubmit', prompt: 'SAFE FIXTURE DO NOT STORE' };
    const holder = path.join(dir, 'holder.js');
    writeFileSync(holder, `
      import { spawn } from 'node:child_process';
      import { existsSync, writeFileSync } from 'node:fs';
      const [helper, store, nonce, raw, go, done] = process.argv.slice(2);
      while (!existsSync(go)) await new Promise(r => setTimeout(r, 15));
      const child = spawn(process.execPath, [helper, store, nonce], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', value => { out += value; });
      child.stderr.on('data', value => { err += value; });
      child.on('close', code => writeFileSync(done, JSON.stringify({ code, out, err })));
      child.stdin.end(raw);
      setInterval(() => {}, 1000);
    `);
    const launch = await prepareClaudeHooks({ session: 'work', socketName, dataDir: dir });
    const settings = JSON.parse(launch.args[1]!);
    const command = settings.hooks.UserPromptSubmit[0].hooks[0].command as string;
    const parts = [...command.matchAll(/'((?:[^']|'"'"')*)'/g)].map((m) => m[1]!.replaceAll('\'"\'"\'', "'"));
    const store = parts.at(-2)!, nonce = parts.at(-1)!;
    const helper = path.join(dir, 'bin/agent-hook.js');
    for (const attempt of [1, 2]) {
      const go = path.join(dir, `go-${attempt}`), done = path.join(dir, `done-${attempt}`);
      tmux(['new-session', '-d', '-s', 'work', process.execPath, holder, helper, store, nonce, JSON.stringify(input), go, done]);
      if (attempt === 1) await launch.activate();
      writeFileSync(go, 'go');
      for (let i = 0; i < 200 && !existsSync(done); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      expect(existsSync(done)).toBe(true);
      expect(JSON.parse(readFileSync(done, 'utf8'))).toEqual({ code: 0, out: '', err: '' });
      const pane = tmux(['list-panes', '-t', 'work:', '-F', '#{session_name}:#{window_id}.#{pane_id}']).trim();
      const activity = await readClaudeActivity({ session: 'work', pane, file, dataDir: dir, socketName });
      if (attempt === 1) {
        expect(activity).toMatchObject({ kind: 'working', source: 'claude-hook', turn: 'fixture-prompt' });
        expect(readFileSync(path.join(store, 'active.json'), 'utf8')).not.toContain('SAFE FIXTURE');
      } else expect(activity).toBeUndefined();
      tmux(['kill-session', '-t', 'work:']);
    }
  }, 15_000);
});

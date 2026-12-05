import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ts from 'typescript';

import { collectClaudeHook, prepareClaudeHooks, readClaudeActivity, type HookBinding } from '../src/agent-hooks.js';

const NOW = Date.parse('2026-11-29T10:00:00Z');
const RAW = JSON.parse(readFileSync(new URL('./fixtures/runtime/claude-hook.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'termhub-hooks-'));
  dirs.push(dir);
  const transcript = path.join(dir, 'fixture-session.jsonl');
  writeFileSync(transcript, '{}\n');
  let now = NOW;
  let binding: HookBinding = { pane: 'work:@1.%1', panePid: 100, sessionId: '$1', sessionCreated: 1000, serverPid: 200, socketPath: '/fixture/tmux/isolated' };
  const current = vi.fn(async () => binding);
  const sources = { now: () => now, binding: current, ownsProcess: async () => true };
  const env = { TMUX: '/fixture/tmux/isolated,200,1', TMUX_PANE: '%1' };
  const place = { session: 'work', pane: binding.pane, file: transcript, socketName: 'isolated', dataDir: dir };
  const input = (event = 'UserPromptSubmit', extra: Record<string, unknown> = {}) => ({ ...RAW, transcript_path: transcript, hook_event_name: event, ...extra });
  return {
    dir, transcript, sources, env, place, input, current,
    clock: (at: number) => { now = at; },
    change: (over: Partial<HookBinding>) => { binding = { ...binding, ...over }; },
    launch: () => prepareClaudeHooks({ session: 'work', cwd: dir, socketName: 'isolated', dataDir: dir }, sources),
  };
}

function commandArgs(args: string[]): [string, string] {
  const settings = JSON.parse(args[1]!) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  const command = settings.hooks.UserPromptSubmit![0]!.hooks[0]!.command;
  const parts = [...command.matchAll(/'((?:[^']|'"'"')*)'/g)].map((m) => m[1]!.replaceAll('\'"\'"\'', "'"));
  return [parts.at(-2)!, parts.at(-1)!];
}

describe('per-launch Claude hooks', () => {
  it('argv содержит только локальные настройки; активация происходит после запуска; хранятся лишь приватные метаданные', async () => {
    const f = fixture();
    const launch = await f.launch();
    expect(launch.args[0]).toBe('--settings');
    const settings = JSON.parse(launch.args[1]!);
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'Stop', 'StopFailure', 'UserPromptSubmit']);
    expect(f.current).not.toHaveBeenCalled();
    const [dir, nonce] = commandArgs(launch.args);
    expect(await collectClaudeHook(dir, nonce, f.input(), { ...f.sources, env: f.env })).toBe(false);
    await launch.activate();
    expect(await collectClaudeHook(dir, nonce, f.input(), { ...f.sources, env: f.env })).toBe(true);
    expect(await readClaudeActivity(f.place, f.sources)).toEqual({ kind: 'working', source: 'claude-hook', at: NOW, observedAt: NOW, turn: 'fixture-prompt-1' });
    const saved = readFileSync(path.join(dir, 'active.json'), 'utf8');
    expect(saved).not.toMatch(/PRIVATE|tool_input|tool_response|last_assistant_message|"prompt"/);
    expect(saved.length).toBeLessThan(4096);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, 'active.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(f.dir)).not.toContain('.claude');
  });

  it('ошибка только StopFailure; post-tool failure сохраняет ход, новый запрос снимает ошибку, SessionEnd инвалидирует', async () => {
    const f = fixture();
    const launch = await f.launch();
    await launch.activate();
    const [dir, nonce] = commandArgs(launch.args);
    const collect = (event: string, extra: Record<string, unknown> = {}) => collectClaudeHook(dir, nonce, f.input(event, extra), { ...f.sources, env: f.env });
    await collect('UserPromptSubmit');
    f.clock(NOW + 1000);
    await collect('PostToolUseFailure', { error: 'tool returned 1' });
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'working', at: NOW + 1000 });
    await collect('StopFailure', { error: 'rate_limit', error_details: 'PRIVATE ERROR DETAILS' });
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'error', message: 'rate_limit' });
    await collect('PostToolUse');
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'error' });
    await collect('UserPromptSubmit', { prompt_id: 'fixture-prompt-2' });
    expect(await readClaudeActivity(f.place, f.sources)).toEqual({ kind: 'working', source: 'claude-hook', at: NOW + 1000, observedAt: NOW + 1000, turn: 'fixture-prompt-2' });
    await collect('Stop', { prompt_id: 'fixture-prompt-1' });
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'working' });
    await collect('Stop', { prompt_id: 'fixture-prompt-2' });
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'idle' });
    await collect('SessionEnd', { prompt_id: 'fixture-prompt-2' });
    expect(await readClaudeActivity(f.place, f.sources)).toBeUndefined();
    expect(await collect('UserPromptSubmit')).toBe(false);
  });

  it('подагент, другой transcript, prompt ID, процесс, сокет и истёкшее состояние не принимаются', async () => {
    const f = fixture();
    const launch = await f.launch();
    await launch.activate();
    const [dir, nonce] = commandArgs(launch.args);
    const opts = { ...f.sources, env: f.env };
    await collectClaudeHook(dir, nonce, f.input(), opts);
    for (const over of [{ agent_id: 'subagent' }, { transcript_path: '/other/fixture-session.jsonl' }, { session_id: 'another' }, { prompt_id: '' }]) {
      expect(await collectClaudeHook(dir, nonce, f.input('Stop', over), opts)).toBe(false);
    }
    expect(await collectClaudeHook(dir, nonce, f.input('Stop'), { ...opts, ownsProcess: async () => false })).toBe(false);
    expect(await collectClaudeHook(dir, nonce, f.input('Stop'), { ...opts, env: { ...f.env, TMUX_PANE: '%2' } })).toBe(false);
    expect(await readClaudeActivity({ ...f.place, file: '/another/file.jsonl' }, f.sources)).toBeUndefined();
    expect(await readClaudeActivity({ ...f.place, socketName: 'another' }, f.sources)).toBeUndefined();
    f.clock(NOW + 10 * 60_000);
    expect(await readClaudeActivity(f.place, f.sources)).toBeUndefined();
    f.clock(NOW);
    f.change({ panePid: 101 });
    expect(await readClaudeActivity(f.place, f.sources)).toBeUndefined();
    expect(await collectClaudeHook(dir, nonce, f.input(), opts)).toBe(false);
  });

  it('новая generation не принимает прежние хуки; failed duplicate/dispose не инвалидирует работающую', async () => {
    const f = fixture();
    const first = await f.launch();
    await first.activate();
    const [dir, nonce] = commandArgs(first.args);
    await collectClaudeHook(dir, nonce, f.input(), { ...f.sources, env: f.env });
    const failed = await f.launch();
    await failed.dispose();
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'working' });
    f.clock(NOW + 1000);
    const next = await f.launch();
    await next.activate();
    expect(await collectClaudeHook(dir, nonce, f.input('StopFailure'), { ...f.sources, env: f.env })).toBe(false);
    await first.dispose();
    const [nextDir, nextNonce] = commandArgs(next.args);
    expect(await collectClaudeHook(nextDir, nextNonce, f.input(), { ...f.sources, env: f.env })).toBe(true);
    expect(await readClaudeActivity(f.place, f.sources)).toMatchObject({ kind: 'working', at: NOW + 1000 });
  });

  it('поворот файла и новая панель с тем же адресом инвалидируют прежнюю запись', async () => {
    const f = fixture();
    const launch = await f.launch();
    await launch.activate();
    const [dir, nonce] = commandArgs(launch.args);
    await collectClaudeHook(dir, nonce, f.input(), { ...f.sources, env: f.env });
    rmSync(f.transcript);
    writeFileSync(f.transcript, '{}\n');
    expect(await readClaudeActivity(f.place, f.sources)).toBeUndefined();
    expect(await collectClaudeHook(dir, nonce, f.input('PostToolUse'), { ...f.sources, env: f.env })).toBe(false);
    f.change({ serverPid: 201, sessionCreated: 2000 });
    expect(await collectClaudeHook(dir, nonce, f.input(), { ...f.sources, env: f.env })).toBe(false);
  });

  it('запущенный helper молчит и всегда возвращает 0 на пустом, битом и чрезмерном stdin', async () => {
    const f = fixture();
    const root = path.join(f.dir, 'helper');
    mkdirSync(path.join(root, 'bin'), { recursive: true });
    mkdirSync(path.join(root, 'dist'), { recursive: true });
    writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    copyFileSync(new URL('../bin/agent-hook.js', import.meta.url), path.join(root, 'bin/agent-hook.js'));
    for (const name of ['agent-hooks', 'tmux-run', 'tmux-session', 'paths']) {
      const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
      const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
      writeFileSync(path.join(root, 'dist', `${name}.js`), compiled.outputText);
    }
    const run = (input: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'bin/agent-hook.js'), f.dir, 'a'.repeat(48)], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', (data) => { out += data; });
      child.stderr.on('data', (data) => { err += data; });
      child.stdin.on('error', () => {});
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
      child.stdin.end(input);
    });
    for (const input of ['', '{broken', JSON.stringify(f.input()), 'x'.repeat(128 * 1024)]) {
      expect(await run(input)).toEqual({ code: 0, out: '', err: '' });
    }
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readCodexNative, readCodexReport } from '../src/agent-native-codex.js';
import { nativeLines } from '../src/agent-native.js';

const raw = (name: string) => readFileSync(new URL(`./fixtures/screens/codex/${name}.txt`, import.meta.url), 'utf8').split('\n');
const plain = (input: readonly string[]) => {
  const lines = nativeLines(input);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines;
};
const menu = (name: string) => readCodexNative(plain(raw(name)), raw(name));

describe('Codex native menu measurements', () => {
  it('recognizes 0.179 status tabs only with their measured header and controls', () => {
    const lines = plain(raw('native-status-tabs'));
    const status = menu('native-status-tabs')!;
    expect(status?.menu).toMatchObject({ id: 'status', command: 'status', title: 'Session status' });
    expect(status.menu.body).toContain('GPT-6.3-Astra');
    expect(status.menu.body).not.toContain('Tip:');
    expect(status.keys).toEqual({ left: '\x1b[D', right: '\x1b[C', back: '\x1b' });
    expect(readCodexNative(lines.slice(0, -1))).toBeUndefined();
    expect(readCodexNative(lines.map(line => line.replace('Session status', 'Something else')))).toBeUndefined();
    expect(readCodexNative(lines.map(line => line.replace('Configuration', 'Different tab')))).toBeUndefined();
  });

  it('allows contiguous visible model rows only with matching scroll markers', () => {
    const lines = plain(raw('native-model-scroll'));
    const first = lines.findIndex(line => line.startsWith('› 1.'));
    expect(menu('native-model-scroll')?.menu.entries[0]).toMatchObject({ key: '1', selected: true });
    const scrolled = [...lines.slice(0, first), '↑', ...lines.slice(first + 1, -2), '› 9. GPT-5.6-Luna', lines.at(-1)!];
    expect(readCodexNative(scrolled)?.menu.entries.at(-1)).toMatchObject({ key: '9', selected: true });
    expect(readCodexNative(scrolled.filter(line => line !== '↑'))).toBeUndefined();
    expect(readCodexNative(scrolled.filter(line => !line.includes('3. GPT-6.2')))).toBeUndefined();
  });

  it('recognizes the rate-limit offer from the screenshot and keeps both choices to stay on the current model', () => {
    const lines = plain(readFileSync(new URL('./fixtures/codex-rate-limit.txt', import.meta.url), 'utf8').split('\n'));
    const result = readCodexNative(lines);
    expect(result?.menu).toMatchObject({
      id: 'model-rate-limit', command: 'model', title: 'Approaching rate limits', body: 'Switch to gpt-6-luna for lower credit usage?',
      entries: [
        { key: '1', label: 'Switch to gpt-6-luna', selected: true, hint: 'Fast and affordable model for easier tasks.' },
        { key: '2', label: 'Keep current model' },
        { key: '3', label: 'Keep current model (never show again)', hint: 'Hide future rate limit reminders about switching models' },
      ], canMove: true,
    });
    expect(result?.keys).toEqual({ confirm: '\r', back: '\x1b' });
    const wrapped = lines.flatMap(line => line.includes('lower credit usage?')
      ? ['  Switch to another-model for lower', '  credit usage?']
      : line.replace('gpt-6-luna', 'another-model'));
    expect(readCodexNative(wrapped)?.menu.entries[0]?.label).toBe('Switch to another-model');
    expect(readCodexNative(lines.filter(line => !line.includes('3. Keep')))).toBeUndefined();
    expect(readCodexNative(lines.map(line => line.replace('1. Switch to gpt-6-luna', '1. Switch to another-model')))).toBeUndefined();
    expect(readCodexNative(lines.slice(0, -1))).toBeUndefined();
    expect(readCodexNative([...lines, '', '› Ask Codex to do anything'])).toBeUndefined();
  });

  it('keeps model choice separate from applying the selected effort', () => {
    const models = menu('native-model')!;
    expect(models?.menu).toMatchObject({ id: 'model', command: 'model', title: 'Select Model and Effort', canMove: true });
    expect(models?.menu.entries).toHaveLength(8);
    expect(models?.menu.entries[0]).toMatchObject({ key: '1', label: 'GPT-6.2-Sol (current)', selected: true });
    expect(models?.keys).toEqual({ confirm: '\r', back: '\x1b' });
    expect(models?.navigation).toEqual({ up: '\x1b[A', down: '\x1b[B' });
    expect(menu('native-model-down')?.menu.entries[1]?.selected).toBe(true);
    expect(models?.historyChanged).toBeUndefined();

    const effort = menu('native-effort-astra-moved')!;
    expect(effort?.menu).toMatchObject({ id: 'model-effort', command: 'model', title: 'Select Reasoning Level for GPT-6.2-Astra' });
    expect(effort?.menu.entries[1]).toMatchObject({ key: '2', label: 'Medium', selected: true });
    expect(effort?.keys).toEqual({ confirm: '\r', session: 's', back: '\x1b' });
    expect(effort?.menu.controls.find((control) => control.id === 'confirm')?.label).toBe('Set as default');
  });

  it('offers session-only selection only when the current effort footer advertises it', () => {
    const advanced = menu('native-effort-more')!;
    expect(advanced?.menu).toMatchObject({ id: 'model-effort-advanced', body: '⚠ Consumes usage limits faster' });
    expect(advanced?.menu.entries.map((entry) => entry.label)).toEqual(['Max', 'Ultra']);
    expect(advanced?.keys.session).toBe('s');
    const more = menu('native-effort-advanced-back')!;
    expect(more?.menu.entries[4]).toMatchObject({ label: 'More reasoning…', selected: true });
    expect(more?.keys).toEqual({ confirm: '\r', back: '\x1b' });
    expect(more?.menu.controls.map((control) => control.id)).not.toContain('session');
  });

  it('retains wrapped permission descriptions and crops the full-access overlay background', () => {
    const permissions = menu('native-permissions')!;
    expect(permissions?.menu.entries[2]).toMatchObject({ label: 'Full Access' });
    expect(permissions?.menu.entries[2]?.hint).toContain('internet without approval');
    const confirm = menu('native-permissions-full-confirm')!;
    expect(confirm?.menu).toMatchObject({ id: 'permissions-full-access', command: 'permissions', title: 'Enable full access?' });
    expect(confirm?.menu.body).toContain('computer and run commands with network');
    expect(confirm?.menu.body).not.toContain('Ask Codex');
    expect(confirm?.menu.body).not.toContain('GPT-6.2-Sol');
    expect(confirm?.menu.entries.map((entry) => entry.label)).toEqual(['Yes, continue anyway', 'Cancel']);
    expect(confirm?.menu.controls.find((control) => control.id === 'confirm')?.dangerous).toBe(true);
    expect(menu('native-permissions-full-down')?.menu.controls.find((control) => control.id === 'confirm')?.dangerous).not.toBe(true);
  });

  it('still reads the earlier measured model and permissions menus', () => {
    expect(menu('menu-model')?.menu.entries[1]).toMatchObject({ label: 'GPT-6-Astra (current)', selected: true });
    expect(menu('menu-permissions')?.menu.entries[1]).toMatchObject({ label: 'Approve for me (current)', selected: true });
  });

  it('refuses untrusted footers, incomplete choices and ordinary idle confirmation output', () => {
    const lines = plain(raw('native-model'));
    expect(readCodexNative(lines.slice(0, -1))).toBeUndefined();
    expect(readCodexNative(lines.map((line) => line.replace('› 1.', '  1.')))).toBeUndefined();
    expect(readCodexNative(lines.map((line) => line.replace('  2.', '  1.')))).toBeUndefined();
    expect(readCodexNative(lines.filter((line) => !line.includes('1. GPT-6.2-Sol')))).toBeUndefined();
    expect(readCodexNative([...lines, '› Ask Codex to do anything'])).toBeUndefined();
    for (const name of ['native-model-session-confirmed', 'native-model-default-confirmed', 'native-new', 'native-clear', 'native-fork']) {
      expect(menu(name)).toBeUndefined();
    }
  });
});

describe('Codex agent command center', () => {
  it('recognizes the 0.179 group shortcut and dot-separated footer', () => {
    const updated = raw('native-agents-multiple').map(line => line.replace('Group: Project  g', 'Group: Project  ⌃g'));
    const lines = plain(updated);
    lines[lines.length - 1] = '  ? help · esc back · ↑/↓ move · enter open · n new';
    expect(readCodexNative(lines, updated)?.menu.entries).toHaveLength(4);
    expect(readCodexNative([...lines.slice(0, -1), '  ? help · esc back'], updated)).toBeUndefined();
  });

  it('reads focus and task details without turning changing Updated times into identity', () => {
    const initial = menu('native-agents-multiple')!;
    expect(initial?.menu).toMatchObject({ id: 'agents', command: 'tasks', title: 'Agent command center', canMove: true });
    expect(initial?.menu.entries.map((entry) => entry.label)).toEqual(['Untitled task', 'Untitled task', 'Проверить статус', 'Проверить статус']);
    expect(initial?.menu.entries[1]).toMatchObject({ key: '2', selected: true, hint: 'Ready' });
    expect(initial?.menu.body).toContain('No prompt available.');
    expect(initial?.menu.body).not.toContain('now');
    expect(initial?.keys).toMatchObject({ confirm: '\r', back: '\x1b', tab: '\t', 'shift-tab': '\x1b[Z', help: '?' });
    expect(initial?.historyChanged).toBe(true);
    const next = menu('native-agents-down')!;
    expect(next?.menu.entries[2]?.selected).toBe(true);
    expect(next?.menu.body).toContain('There’s no active goal');
    expect(next?.menu.body).not.toContain('4m ago');
    const changedTimes = raw('native-agents-down').map((line) => line.replace(/\d+[sm] ago/g, '9h ago'));
    expect(readCodexNative(plain(changedTimes), changedTimes)).toEqual(next);
  });

  it('includes the ANSI-only selected filter in scope, including empty filters', () => {
    const all = menu('native-agents')!;
    const empty = menu('native-agents-filter')!;
    expect(all?.scope).toBe('Project:All');
    expect(empty?.scope).toBe('Project:Needs you');
    expect(empty?.menu.body).toContain('Filter: Needs you');
    expect(empty?.menu.body).toContain('No matching tasks');
    expect(empty?.menu.entries).toEqual([]);
    expect(empty?.keys.confirm).toBeUndefined();
    expect(empty?.keys.tab).toBe('\t');
    expect(empty?.navigation).toBeUndefined();
    expect(readCodexNative(plain(raw('native-agents')))).toBeUndefined();
  });

  it('renders measured help as text with only its measured back action', () => {
    const help = menu('native-agents-help')!;
    expect(help?.menu).toMatchObject({ id: 'agents-help', command: 'tasks', entries: [] });
    expect(help?.menu.body).toContain('Task shortcuts');
    expect(help?.keys).toEqual({ back: '\x1b' });
    expect(help?.menu.controls).toEqual([{ id: 'back', label: 'Back' }]);
  });

  it('refuses clipped or ambiguous command-center rows', () => {
    const lines = plain(raw('native-agents-multiple'));
    expect(readCodexNative(lines.slice(1), raw('native-agents-multiple'))).toBeUndefined();
    expect(readCodexNative(lines.map((line) => line.replace('› ○', '  ○')), raw('native-agents-multiple'))).toBeUndefined();
    expect(readCodexNative(lines.slice(0, -1), raw('native-agents-multiple'))).toBeUndefined();
  });
});

describe('Codex inline reports', () => {
  it('separates the 0.179 composer and Local shortcut from inline reports', () => {
    expect(readCodexReport(plain(raw('framed-idle')), 'new')?.menu.report).toBe(true);
    const frame = plain(raw('framed-idle')).slice(-6);
    const fork = plain(raw('native-fork'));
    const end = fork.findLastIndex(line => line.startsWith('› '));
    const before = fork.slice(0, end);
    expect(readCodexReport([...before, ...frame], 'fork')?.menu.report).toBe(true);
    expect(readCodexReport([...before, '• Unexpected reply', ...frame], 'fork')).toBeUndefined();
  });

  it('confirms a fork only from the measured success marker immediately before the composer', () => {
    const measured = plain(raw('native-fork'));
    const report = readCodexReport(measured, 'fork');
    expect(report?.menu).toMatchObject({ id: 'fork-report', command: 'fork', report: true, entries: [], controls: [] });
    expect(report?.menu.body).toContain('Fork created. You can continue here.');
    expect(report?.keys).toEqual({});
    const confirmation = measured.findIndex((line) => line.trim() === '• Fork created. You can continue here.');
    expect(readCodexReport(measured.slice(confirmation), 'fork')?.menu.report).toBe(true);
    expect(readCodexReport(measured.map((line) => line.replace('Fork created. You can continue here.', 'Cannot fork this conversation.')), 'fork')).toBeUndefined();
    expect(readCodexReport(plain(raw('native-new')), 'fork')).toBeUndefined();
    const composer = measured.findLastIndex((line) => line.startsWith('› '));
    expect(readCodexReport([...measured.slice(0, composer), '• A later unrelated answer.', ...measured.slice(composer)], 'fork')).toBeUndefined();
  });

  it('extracts the status block between the command echo and composer without exposing terminal controls', () => {
    const report = readCodexReport(plain(raw('native-status')), 'status')!;
    expect(report?.menu).toMatchObject({ id: 'status-report', command: 'status', report: true, entries: [], controls: [] });
    expect(report?.menu.body).toContain('Permissions:         Read Only');
    expect(report?.menu.body).toContain('Context window:');
    expect(report?.menu.body).not.toContain('4/status');
    expect(report?.menu.body).not.toContain('Ask Codex');
    expect(report?.keys).toEqual({});
    expect(report?.navigation).toBeUndefined();
    expect(readCodexReport(plain(raw('native-status')), 'mcp')).toBeUndefined();
  });

  it('extracts both summary and verbose MCP reports as read-only text', () => {
    const summary = readCodexReport(plain(raw('native-mcp')), 'mcp')!;
    expect(summary?.menu).toMatchObject({ id: 'mcp-report', command: 'mcp', title: 'MCP Tools', report: true });
    expect(summary?.menu.body).toContain('codex_tui: connected (12 tools)');
    expect(summary?.menu.body).not.toContain('Account:');
    const verbose = readCodexReport(plain(raw('native-mcp-verbose-wide')), 'mcp')!;
    expect(verbose?.menu.body).toContain('• Tools: create_thread');
    expect(verbose?.menu.body).toContain('• Resources:');
    expect(verbose?.keys).toEqual({});
    expect(verbose?.menu.controls).toEqual([]);
  });

  it('keeps a read-only MCP report readable when server state text changes', () => {
    const measured = plain(raw('native-mcp'));
    const header = measured.findIndex((line) => line.trim() === '🔌  MCP Tools');
    const composer = measured.findLastIndex((line) => line.startsWith('› '));
    for (const body of ['', '  No configured servers.', '  • example: disconnected']) {
      const lines = [...measured.slice(0, header + 1), '', body, '', ...measured.slice(composer)];
      const report = readCodexReport(lines, 'mcp');
      expect(report?.menu.report).toBe(true);
      expect(report?.menu.body).toContain(body.trim());
      expect(report?.keys).toEqual({});
      expect(report?.menu.controls).toEqual([]);
    }
  });

  it('refuses clipped headers, stale reports followed by a conversation, and a loading inventory', () => {
    expect(readCodexReport(plain(raw('native-mcp-verbose')), 'mcp')).toBeUndefined();
    const status = plain(raw('native-status'));
    const marker = status.findIndex((line) => line.trim() === '/status');
    expect(readCodexReport(status.slice(marker + 1), 'status')).toBeUndefined();
    const input = status.findLastIndex((line) => line.startsWith('› '));
    expect(readCodexReport([...status.slice(0, input), '› another request', '• another answer', ...status.slice(input)], 'status')).toBeUndefined();
    const mcp = plain(raw('native-mcp'));
    const composer = mcp.findLastIndex((line) => line.startsWith('› '));
    expect(readCodexReport([...mcp.slice(0, composer), '• Loading MCP inventory…', ...mcp.slice(composer)], 'mcp')).toBeUndefined();
  });
});

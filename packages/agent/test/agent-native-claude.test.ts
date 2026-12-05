import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readClaudeNative, readClaudeReport } from '../src/agent-native-claude.js';

function shot(name: string) {
  const raw = readFileSync(new URL(`./fixtures/screens/claude/${name}.txt`, import.meta.url), 'utf8').split('\n');
  const lines = raw.map((line) => line.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trimEnd());
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return { raw, lines };
}
function read(name: string) {
  const { raw, lines } = shot(name);
  return readClaudeNative(lines, raw);
}

describe('Claude native menus from isolated live captures', () => {
  it('keeps model focus separate from session-only/default confirmation and effort', () => {
    const value = read('native-model')!;
    expect(value?.menu.command).toBe('model');
    expect(value.menu.entries).toHaveLength(5);
    expect(value.menu.entries.find((e) => e.selected)).toMatchObject({ key: '4', label: 'Sonnet ✔' });
    expect(value.menu.entries[4]?.hint).toContain('over 100k');
    expect(value.menu.body).toContain('Medium effort');
    expect(value.keys).toMatchObject({ confirm: '\r', session: 's', 'effort-down': '\x1b[D', 'effort-up': '\x1b[C', back: '\x1b' });
    expect(read('native-model-effort-high')?.menu.body).toContain('High effort');
    expect(value.navigation).toEqual({ up: '\x1b[A', down: '\x1b[B' });
  });

  it('accepts the older genuine model confirmation and its unnumbered More models row', () => {
    expect(read('menu-model')?.menu.entries.at(-1)).toMatchObject({ key: 'more', label: 'More models' });
    const value = read('menu-model-confirm')!;
    expect(value?.menu.id).toBe('model-confirm');
    expect(value.menu.entries.map((e) => e.label)).toEqual(['Yes, switch to Sonnet 5.5', 'No, go back']);
    expect(value.keys.confirm).toBe('\r');
  });

  it('distinguishes permissions tab focus from list focus despite identical pointers', () => {
    const tabs = read('native-permissions-allow')!;
    const list = read('native-permissions-rule-list')!;
    expect(tabs?.focus).toBe('tabs');
    expect(tabs.keys.confirm).toBeUndefined();
    expect(list?.focus).toBe('list');
    expect(list.keys.confirm).toBe('\r');
    expect(list.menu.entries.map((e) => e.label)).toEqual(['Add a new rule…', 'Read(./probe.txt)']);
    expect(tabs.scope).not.toBe(list.scope);
  });

  it.each([
    ['allow', 'Allow'], ['ask', 'Ask'], ['deny', 'Deny'], ['auto', 'Auto mode'], ['workspace', 'Workspace'], ['recent', 'Recently blocked'],
  ])('binds the %s permissions tab to its current scope', (fixture, tab) => {
    const value = read(`native-permissions-${fixture}`)!;
    expect(value?.menu.command).toBe('permissions');
    expect(value.scope).toContain(tab);
    expect(value.keys).toMatchObject({ 'tab-previous': '\x1b[D', 'tab-next': '\x1b[C', back: '\x1b' });
  });

  it('reads rule input and binds exactly the measured end/erase keys', () => {
    const value = read('native-permissions-add-typed')!;
    expect(value?.menu.input).toMatchObject({ label: 'Rule', value: 'Read(./temporary.txt)' });
    expect(value.input).toEqual({ end: '\x05', clear: '\x15' });
    expect(value.keys.confirm).toBe('\r');
    expect(read('native-permissions-add-cleared')?.menu.input?.value).toBe('');
    const scope = read('native-permissions-scope')!;
    expect(scope.menu.entries).toHaveLength(3);
    expect(scope.menu.entries[0]).toMatchObject({ label: 'Project settings (local)', selected: true });
  });

  it('does not present a rule delete confirmation as an editable rule', () => {
    const value = read('native-permissions-rule-actions')!;
    expect(value?.menu.title).toBe('Delete allow rule?');
    expect(value.menu.entries.map((e) => e.label)).toEqual(['Yes, delete', 'No, cancel']);
    expect(value.menu.entries[1]?.selected).toBe(true);
    expect(value.menu.input).toBeUndefined();
  });

  it('search text is editable only while the search field owns focus', () => {
    const search = read('native-permissions-search')!;
    const list = read('native-permissions-search-list')!;
    expect(search?.menu.input?.value).toBe('probe');
    expect(search.focus).toBe('tabs');
    expect(search.keys.confirm).toBeUndefined();
    expect(search.input).toEqual({ end: '\x05', clear: '\x15' });
    expect(list?.menu.input).toBeUndefined();
    expect(list.focus).toBe('list');
    expect(list.keys.search).toBe('/');
    expect(read('native-permissions-search-cleared')?.menu.input?.value).toBe('');
  });

  it.each([['native-status', 'Status'], ['native-usage', 'Usage']])('reads %s with a tab-bound scope', (fixture, tab) => {
    const value = read(fixture)!;
    expect(value?.scope).toBe(`settings:${tab}`);
    expect(value.menu.entries).toEqual([]);
    expect(value.menu.body).toContain(tab === 'Status' ? 'Version:' : 'Estimated cost:');
    expect(value.keys['tab-next']).toBe('\x1b[C');
  });

  it('recognizes task list, direct detail and immediate stop without guessing a title', () => {
    const list = read('native-tasks-list')!;
    expect(list?.menu.command).toBe('tasks');
    expect(list.menu.entries.map((e) => e.label)).toEqual(['⏺ sleep 180', 'Earlier in this session (0)']);
    expect(list.keys).toMatchObject({ confirm: '\r', stop: 'x' });
    const detail = read('native-tasks-details')!;
    expect(detail.menu.title).toBe('sleep 180');
    expect(detail.menu.entries).toEqual([]);
    expect(detail.keys).toMatchObject({ back: '\x1b[D', close: '\x1b', stop: 'x' });
    expect(read('native-tasks-empty')?.keys.confirm).toBeUndefined();
  });

  it('keeps preceding tasks when the cursor moves to the history row', () => {
    const { lines, raw } = shot('native-tasks-list');
    const moved = lines.map((line) => line.replace('❯ ⏺ sleep 180', '  ⏺ sleep 180').replace('      Earlier in this session (0)', '  ❯ Earlier in this session (0)'));
    const value = readClaudeNative(moved, raw)!;
    expect(value?.menu.entries.map((entry) => entry.label)).toEqual(['⏺ sleep 180', 'Earlier in this session (0)']);
    expect(value.keys.stop).toBeUndefined();
  });

  it('keeps rewind navigation separate from its final destructive action', () => {
    const list = read('native-rewind-timeline')!;
    expect(list?.menu.entries.map((e) => e.label)).toEqual(['/model', '/permissions', '! sleep 45', '! sleep 180', '(current)']);
    expect(list.historyChanged).not.toBe(true);
    const options = read('native-rewind-options')!;
    expect(options.menu.entries.map((e) => e.label)).toEqual(['Restore conversation', 'Summarize from here', 'Summarize up to here', 'Never mind']);
    expect(options.historyChanged).toBe(true);
    const { lines, raw } = shot('native-rewind-options');
    const cancel = lines.map((line) => line.replace('❯ 1. Restore conversation', '  1. Restore conversation').replace('  4. Never mind', '❯ 4. Never mind'));
    expect(readClaudeNative(cancel, raw)?.historyChanged).not.toBe(true);
  });

  it('offers only cancellation after a failed rewind summary', () => {
    const value = read('native-rewind-summary')!;
    expect(value?.menu.body).toContain("Couldn't summarize");
    expect(value.keys).toEqual({ back: '\x1b' });
    expect(value.historyChanged).not.toBe(true);
  });

  it('keeps rewind entry identity stable while crossing both optional summary fields', () => {
    const names = ['native-rewind-options', 'native-rewind-summary-selected', 'native-rewind-summary-up-selected', 'native-rewind-never-mind'];
    const expected = ['Restore conversation', 'Summarize from here', 'Summarize up to here', 'Never mind'];
    for (const name of names) {
      const value = read(name)!;
      expect(value?.menu.entries.map((entry) => entry.label), name).toEqual(expected);
      expect(value.menu.entries.every((entry) => entry.hint === undefined), name).toBe(true);
    }
    expect(read('native-rewind-never-mind')?.menu.input).toBeUndefined();
    expect(read('native-rewind-never-mind')?.historyChanged).toBe(false);
  });

  it.each([
    ['native-rewind-summary-selected', ''],
    ['native-rewind-summary-typed', 'native summary note'],
    ['native-rewind-summary-cleared', ''],
    ['native-rewind-summary-up-selected', ''],
    ['native-rewind-summary-up-typed', 'second native note'],
    ['native-rewind-summary-placeholder-text', 'add context (optional)'],
  ])('reads %s as an optional input without changing the entry label', (name, text) => {
    const value = read(name)!;
    expect(value?.menu.input).toEqual({ label: 'Summary context', value: text, placeholder: 'add context (optional)' });
    expect(value.input).toEqual({ end: '\x05', clear: '\x15' });
    expect(value.historyChanged).toBe(true);
  });

  it('preserves code-restore warnings and resets history only for a conversation change', () => {
    // Составной снимок: живой layout, подписи из установленного CLI; выполнение
    // отката кода не измерено, это отдельно отмечено в метаданных снимка.
    const value = read('native-rewind-code-composed')!;
    expect(value?.menu.entries.map((entry) => entry.label)).toEqual([
      'Restore code and conversation', 'Restore conversation', 'Restore code',
      'Summarize from here', 'Summarize up to here', 'Never mind',
    ]);
    expect(value.menu.body).toContain("Files that changed while commands ran can't be restored.");
    expect(value.historyChanged).toBe(true);
    const { lines } = shot('native-rewind-code-composed');
    const codeOnly = lines.map((line) => line.replace('❯ 1. Restore code and conversation', '  1. Restore code and conversation').replace('  3. Restore code', '❯ 3. Restore code'));
    const selected = readClaudeNative(codeOnly)!;
    expect(selected.historyChanged).toBe(false);
    expect(selected.menu.controls.find((item) => item.id === 'confirm')?.dangerous).toBe(true);
  });

  it('follows the MCP hierarchy and distinguishes disabled server actions', () => {
    expect(read('native-mcp-list')?.menu.entries[0]?.label).toBe('✔ native-probe');
    expect(read('native-mcp-details')?.menu.entries.map((e) => e.label)).toEqual(['View tools', 'Reconnect', 'Disable in this project', 'Back']);
    expect(read('native-mcp-disabled-details')?.menu.entries.map((e) => e.label)).toEqual(['Enable', 'Back']);
    expect(read('native-mcp-tools')?.menu.entries[0]?.label).toBe('echo_probe');
    const tool = read('native-mcp-tool')!;
    expect(tool.menu.body).toContain('mcp__native-probe__echo_probe');
    expect(tool.menu.entries).toEqual([]);
    expect(tool.keys).toEqual({ back: '\x1b' });
  });

  it('does not infer modal commands from inline reports or prompt text', () => {
    for (const fixture of ['native-context', 'native-branch', 'native-clear', 'native-mcp-empty', 'native-model-session-applied', 'shell', 'input', 'question']) {
      expect(read(fixture), fixture).toBeUndefined();
    }
    const { lines } = shot('native-model');
    expect(readClaudeNative(lines.map((line) => line.replace('Select model', 'An unknown model picker')))).toBeUndefined();
    expect(readClaudeNative(lines.map((line) => line.replace('❯ 4.', '  4.')))).toBeUndefined();
    expect(readClaudeNative([...lines, '❯ user text'])).toBeUndefined();
  });

  it('returns inline reports without keys and only for the requested current command', () => {
    const { lines } = shot('native-context');
    const value = readClaudeReport(lines, 'context')!;
    expect(value?.menu.report).toBe(true);
    expect(value.menu.body).toContain('14.7k/1m tokens');
    expect(value.keys).toEqual({});
    expect(value.menu.controls).toEqual([]);
    expect(readClaudeReport(lines, 'mcp')).toBeUndefined();
    expect(readClaudeReport(shot('native-mcp-empty').lines, 'mcp')?.menu.body).toContain('No MCP servers loaded');
    expect(readClaudeReport(shot('native-branch').lines, 'fork')?.menu.body).toContain('Branched session');
  });
});

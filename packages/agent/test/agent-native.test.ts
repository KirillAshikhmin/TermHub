import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readScreen } from '../src/agent-screen.js';
import { profileOf } from '../src/agent-profiles.js';
import { nativeLines } from '../src/agent-native.js';

const fixture = (agent: 'claude' | 'codex', name: string) => readFileSync(new URL(`./fixtures/screens/${agent}/${name}.txt`, import.meta.url), 'utf8').split('\n');

describe('native CLI menus', () => {
  it.each(['menu-trust', 'menu-trust-live'])('показывает доверие новой папке (%s) с предупреждением и обоими вариантами', name => {
    const lines = fixture('claude', name);
    const screen = readScreen(lines, profileOf('claude'));
    expect(screen).toMatchObject({ kind: 'menu', menu: 'trust', native: {
      command: 'permissions', title: 'Accessing workspace:',
      entries: [{ key: '1', label: 'No, exit', selected: true }, { key: '2', label: 'Yes, I trust this folder' }],
      controls: [{ id: 'confirm' }, { id: 'back' }],
    } });
    expect(screen.native?.body).toContain('/home/user/probe');
    expect(screen.native?.body).toContain('Quick safety check:');
    expect(screen.native?.body).toContain('read, edit, and execute files here.');
    const plain = nativeLines(lines);
    for (const other of [plain.slice(2), plain.map(line => line.replace('Enter to', 'Tab to')),
      plain.map(line => line.replace('Yes, I trust this folder', 'Another choice')),
      [...lines, ...fixture('claude', 'idle')]]) {
      expect(readScreen(other, profileOf('claude')).native).toBeUndefined();
    }
  });
  it('показывает уведомление Auto mode со снимка, включая условия для шлюза и подсказки Claude', () => {
    const lines = readFileSync(new URL('./fixtures/claude-auto-notice.txt', import.meta.url), 'utf8').split('\n');
    const screen = readScreen(lines, profileOf('claude'));
    expect(screen).toMatchObject({ kind: 'menu', native: {
      command: 'notice', title: "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
      entries: [], controls: [{ id: 'continue' }, { id: 'cancel' }],
    } });
    expect(screen.native?.body).toContain('api.deepseek.com');
    expect(screen.native?.body).toContain('or it will be denied.');
    expect(screen.native?.body).toContain('https://code.claude.com/docs/en/auto-mode-classifier-billing');
    expect(screen.native?.body).not.toContain('Previous message');
  });

  it('узнаёт другие формулировки и переносы по действующей рамке и подсказкам', () => {
    const frame = ['─'.repeat(32), '  Another question about', '  this session?', '', '  Full explanation.', '', '  Enter to continue ·', '  Esc to cancel'];
    const read = (rows: string[]) => readScreen(rows, profileOf('claude')).native;
    expect(read(frame)).toMatchObject({ title: 'Another question about this session?', body: 'Full explanation.' });
    expect(read([...frame.slice(0, -2), '  Esc to close'])?.controls.map(c => c.id)).toEqual(['close']);
    for (const other of [frame.slice(1), frame.slice(0, -1), [...frame, '❯ next prompt'],
      [...frame, ...fixture('claude', 'idle')], frame.map(s => s.replace('Full explanation.', '❯ 1. Selected option')),
      frame.map(s => s.replace('Full explanation.', '╭─────────╮')), frame.map(s => s.replace('Esc to cancel', 'Tab to select'))]) {
      expect(read(other)).toBeUndefined();
    }
    expect(readScreen(frame, profileOf('codex')).native).toBeUndefined();
    const composer = ['─'.repeat(32), '❯ draft', ...frame];
    expect(readScreen(composer, profileOf('claude'))).toMatchObject({ kind: 'idle', input: 'draft' });
    const overlay = ['─'.repeat(32), '❯ draft', '─'.repeat(32), '▔'.repeat(32), '  Session notice', '', '  Esc to close'];
    expect(read(overlay)?.title).toBe('Session notice');
  });

  it('reads Codex model names and current pointer from its actual menu', () => {
    const result = readScreen(fixture('codex', 'menu-model'), profileOf('codex'));
    expect(result.native).toMatchObject({ command: 'model', title: 'Select Model and Effort' });
    expect(result.native?.entries).toHaveLength(8);
    expect(result.native?.entries[1]).toMatchObject({ key: '2', label: 'GPT-6-Astra (current)', selected: true });
    expect(result.native?.controls.map((c) => c.id)).toEqual(['confirm', 'back']);
  });
  it('keeps the permission descriptions and full access warning visible', () => {
    const result = readScreen(fixture('codex', 'menu-permissions'), profileOf('codex'));
    expect(result.native?.command).toBe('permissions');
    expect(result.native?.entries[2]?.hint).toContain('Use with caution');
  });
  it('does not expose actions for a model title quoted in normal conversation', () => {
    const lines = fixture('codex', 'menu-model').map((line) => line.includes('select ·') ? 'a quoted footer' : line);
    expect(readScreen(lines, profileOf('codex')).native).toBeUndefined();
  });
  it('refuses a truncated list without a unique selected row', () => {
    const lines = fixture('codex', 'menu-model').map((line) => line.replace('› 2.', '  2.'));
    expect(readScreen(lines, profileOf('codex')).native).toBeUndefined();
  });
});

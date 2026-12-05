import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readScreen } from '../src/agent-screen.js';
import { profileOf } from '../src/agent-profiles.js';

const fixture = (agent: 'claude' | 'codex', name: string) => readFileSync(new URL(`./fixtures/screens/${agent}/${name}.txt`, import.meta.url), 'utf8').split('\n');

describe('native CLI menus', () => {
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

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { profileOf } from '../src/agent-profiles.js';
import { readNative } from '../src/agent-native.js';
import { actNative } from '../src/agent-native-actions.js';
import { readScreen } from '../src/agent-screen.js';

const { panels } = JSON.parse(readFileSync(new URL('./fixtures/claude-btw.json', import.meta.url), 'utf8')) as {
  panels: Record<'loading' | 'ready' | 'narrow' | 'scrolled' | 'earlier', string[]>;
};
const claude = profileOf('claude');

describe('Claude /btw panel', () => {
  it('recognizes the waiting frame and keeps its stamp stable while the spinner animates', () => {
    const frame = readNative(panels.loading, 'claude')!;
    expect(frame?.menu.title).toBe('/btw Example question?');
    expect(frame.menu.body).toContain('Answering…');
    expect(frame.keys).toEqual({ close: '\x1b' });
    expect(readNative(panels.loading.map(line => line.replace('✻', '✽')), 'claude')).toEqual(frame);
  });
  it('shows the question and its answer and excludes the main conversation', () => {
    const screen = readScreen(['❯ unrelated main question', 'Resume session', ...panels.ready], claude);
    expect(screen).toMatchObject({ kind: 'menu', menu: 'btw', native: {
      title: '/btw Example question?', body: 'Probe answer from the side panel.',
    } });
    expect(readNative(panels.ready, 'codex')).toBeUndefined();
  });
  it('reads the wrapped footer, visible scroll directions and selected question in history', () => {
    const narrow = readNative(panels.narrow, 'claude')!;
    expect(narrow?.menu.title).toBe('/btw Another question, long answer?');
    expect(narrow.menu.body).toContain('Paragraph 1.');
    expect(narrow.menu.body).not.toMatch(/↑|↓|Esc to|f to fork/);
    expect(narrow.keys).toEqual({ down: '\x1b[B', previous: '\x1b[1;2D', close: '\x1b' });
    expect(readNative(panels.scrolled, 'claude')?.keys.up).toBe('\x1b[A');
    const earlier = readNative(panels.earlier, 'claude')!;
    expect(earlier?.menu.title).toBe('/btw Example question?');
    expect(earlier.keys).toEqual({ next: '\x1b[1;2C', close: '\x1b' });
  });
  it('requires an active framed panel and its footer before exposing keys', () => {
    for (const lines of [
      panels.ready.slice(1), panels.ready.slice(0, -1), [...panels.ready, '❯'],
      panels.ready.map(line => line.replace('Esc to close', 'Esc to quit')),
      panels.ready.map(line => line.replace('/btw ', '/btween ')),
    ]) expect(readNative(lines, 'claude')).toBeUndefined();
  });
  it('does not mistake an arriving answer for confirmation that the panel closed', async () => {
    const observed = (lines: string[]) => ({
      screen: readScreen(lines, claude, undefined, s => s.menu.body!),
      native: readNative(lines, 'claude'),
    });
    const waiting = observed(panels.loading);
    const ready = observed(panels.ready);
    const sent: string[] = [];
    const result = await actNative(waiting, { kind: 'native', op: 'control', control: 'close', stamp: waiting.screen.native!.stamp }, {
      read: async () => sent.length ? ready : waiting,
      send: async key => { sent.push(key); }, paste: async () => {}, sleep: async () => {},
    });
    expect(sent).toEqual(['\x1b']);
    expect(result).toMatchObject({ ok: false, reason: 'stale' });
  });
});

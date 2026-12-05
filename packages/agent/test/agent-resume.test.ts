import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentId, ChatAction } from '@termhub/protocol/chat';

import { sessionAct, sessionLive, type LiveSources } from '../src/agent-live.js';
import { profileOf } from '../src/agent-profiles.js';
import { readScreen } from '../src/agent-screen.js';
import { actPage, parseAction } from '../src/chat-request.js';

function fixture(agent: AgentId, name = 'resume'): string[] {
  return readFileSync(new URL(`./fixtures/screens/${agent}/${name}.txt`, import.meta.url), 'utf8').split('\n');
}

function read(agent: AgentId, name = 'resume') {
  return readScreen(fixture(agent, name), profileOf(agent));
}

const codex = fixture('codex');
const moved = fixture('codex', 'resume-moved');
const codexRows = codex.map((line, index) => line.includes('Draft an implementation') || line.includes('Investigate a background worker') ? index : -1)
  .filter((index) => index >= 0);
function reordered(lines: string[]): string[] {
  const [a, b] = codexRows as [number, number];
  const result = [...lines];
  [result[a], result[b]] = [result[b]!, result[a]!];
  return result;
}

function pane(agent: AgentId, initial: string[], react: (key: string) => string[] | undefined = () => undefined) {
  let lines = initial;
  let process = 100;
  const sends: string[] = [];
  const send = (key: string) => {
    sends.push(key);
    lines = react(key) ?? lines;
  };
  const sources: Partial<LiveSources> = {
    socketName: 'mock-resume',
    capture: async () => ({ lines, pane: 'work:@1.%2', command: agent === 'codex' ? 'codex' : '2.1.329', cols: 120, rows: 45, alt: false, process }),
    resolve: async () => ({ ok: true, agent, files: ['/old.jsonl'], complete: true, live: true }),
    send: async (_session, bytes) => send(new TextDecoder().decode(bytes)),
    paste: async (_session, query) => send(`paste:${query}`),
    version: async () => ({}),
    activity: async () => undefined,
    sleep: async () => undefined,
  };
  return {
    sources, sends,
    show: (next: string[]) => { lines = next; },
    restart: () => { process++; },
  };
}

async function seen(sources: Partial<LiveSources>) {
  const live = await sessionLive('work', sources);
  expect(live).toMatchObject({ ok: true, screen: { resume: { stamp: expect.stringMatching(/^[a-f\d]{64}$/) } } });
  if (!live.ok || !live.screen.resume) throw new Error('missing resume menu');
  return live.screen.resume;
}

describe('/resume screens', () => {
  it('reads Codex rows, marker and footer in both measured layouts', () => {
    expect(read('codex')).toMatchObject({
      kind: 'menu', menu: 'resume',
      resume: { query: '', canClear: false, summary: '1 / 9', entries: [
        { label: 'Draft an implementation outline', meta: '9m ago', selected: true },
        { label: 'Investigate a background worker', meta: '11d ago' },
        ...Array.from({ length: 7 }, () => expect.any(Object)),
      ] },
    });
    expect(read('codex', 'resume-narrow').resume?.entries.find((entry) => entry.selected)?.label)
      .toBe('Investigate a background worker');
  });

  it('reads Claude rows with adjacent metadata but excludes the project heading', () => {
    const result = read('claude');
    expect(result).toMatchObject({
      kind: 'menu', menu: 'resume',
      resume: { query: '', canClear: false, entries: [
        { label: 'Write a guide for an example application', meta: '1 day ago · demo · 2.1MB', selected: true },
        { label: 'Update the text spacing', meta: '3 days ago · demo · 1.5MB' },
        { label: 'Investigate a stalled download', meta: '4 days ago · demo · 7.3KB' },
        { label: 'Review an error report', meta: '5 days ago · demo · 6.7MB' },
      ] },
    });
    expect(read('claude', 'resume-narrow').resume).toMatchObject({ summary: '1 / 4', entries: expect.any(Array) });
  });

  it.each(['codex', 'claude'] as const)('keeps %s no-results search open with a clear control', (agent) => {
    expect(read(agent, 'resume-search')).toMatchObject({
      kind: 'menu', menu: 'resume', resume: { query: 'example-missing', canClear: true, entries: [] },
    });
  });

  it('reads clearable Claude search mode even when the query is empty', () => {
    expect(read('claude', 'resume-clear').resume).toMatchObject({ query: '', canClear: true });
  });

  it('keeps a Claude query visible after the footer changes from clear to close', () => {
    expect(read('claude', 'resume-match').resume).toMatchObject({ query: 'example', canClear: true });
    expect(read('claude', 'resume-match-browse').resume).toMatchObject({ query: 'example', canClear: false,
      entries: [{ label: 'Write a guide for an example application', selected: true }, { label: 'Update the text spacing' }],
    });
  });

  it('leaves an unverified footer or duplicate visible rows for the terminal', () => {
    const profile = profileOf('codex');
    expect(readScreen(codex.map((line) => line.replace(' browse', ' unrecognized')), profile).resume).toBeUndefined();
    expect(readScreen(codex.map((line, i) => i === codexRows[1] ? '    9m ago     Draft an implementation outline' : line), profile).resume)
      .toBeUndefined();
  });
});

describe('/resume actions', () => {
  it('accepts only supported stamped actions and keeps search text on one line', async () => {
    const stamp = '1a'.repeat(32);
    const base = { kind: 'resume', stamp };
    for (const action of [{ op: 'move', direction: 'up' }, { op: 'select', option: '2' }, { op: 'search', query: 'two words 🐈' }, { op: 'search', query: '' }, { op: 'cancel' }]) {
      expect(parseAction({ ...base, ...action, extra: true })).toEqual({ ...base, ...action });
    }
    for (const action of [{ op: 'search' }, { op: 'search', query: 'bad\ntext' }, { op: 'search', query: '\x1b[A' }, { op: 'search', query: '\x9bA' }, { op: 'search', query: 'a\u2028b' }, { op: 'search', query: 'a'.repeat(257) }, { op: 'move', direction: 'left' }, { op: 'select', option: '\r' }, { op: 'cancel', stamp: '' }, { op: 'archive' }]) {
      expect(parseAction({ ...base, ...action })).toBeNull();
    }
    const run = () => { throw new Error('invalid input reached runner'); };
    expect(await actPage(run, { session: 'work', action: { kind: 'resume', op: 'cancel' } }))
      .toMatchObject({ ok: false, reason: 'unsupported' });
  });

  it('validates movement and reads the selected row again before Enter', async () => {
    const f = pane('codex', codex, (key) => key === '\x1b[B' ? moved : key === '\r' ? fixture('codex', 'input-paragraph') : undefined);
    const menu = await seen(f.sources);
    const result = await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[1]!.key }, f.sources);
    expect(result).toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sends).toEqual(['\x1b[B', '\r']);
  });

  it('sends no key for an outdated menu, a changed process, or a foreign socket', async () => {
    const f = pane('codex', codex);
    const menu = await seen(f.sources);
    const action: ChatAction = { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[1]!.key };
    f.show(reordered(codex));
    expect(await sessionAct('work', action, f.sources)).toMatchObject({ ok: false, reason: 'stale' });
    f.show(codex);
    expect(await sessionAct('work', action, { ...f.sources, socketName: 'other' })).toMatchObject({ ok: false, reason: 'stale' });
    f.restart();
    expect(await sessionAct('work', action, f.sources)).toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual([]);
  });

  it.each([
    ['show all projects', 'show current project'],
    ['only show current branch', 'show all branches'],
  ])('rejects a Claude stamp after a scope change (%s)', async (before, after) => {
    const f = pane('claude', fixture('claude'), (key) => key === '\r' ? fixture('claude', 'input') : undefined);
    const menu = await seen(f.sources);
    f.show(fixture('claude').map((line) => line.replace(before, after)));
    expect((await seen(f.sources)).stamp).not.toBe(menu.stamp);
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[0]!.key }, f.sources))
      .toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual([]);
  });

  it('stops before Enter as soon as an arrow reveals a reordered list', async () => {
    const f = pane('codex', codex, (key) => key === '\x1b[B' ? reordered(moved) : undefined);
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[1]!.key }, f.sources))
      .toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual(['\x1b[B']);
  });

  it('stops before Enter when the verified row changes in the last capture', async () => {
    const f = pane('codex', codex, (key) => key === '\x1b[B' ? moved : undefined);
    const menu = await seen(f.sources);
    const capture = f.sources.capture!;
    let capturesAfterArrow = 0;
    f.sources.capture = async (session) => {
      const shot = await capture(session);
      return f.sends.length > 0 && ++capturesAfterArrow > 1 ? { ...shot, lines: codex } : shot;
    };
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[1]!.key }, f.sources))
      .toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual(['\x1b[B']);
  });

  it('stops when the agent process changes under the same pane process', async () => {
    let agentProcess = 'before';
    const f = pane('codex', codex, (key) => {
      if (key !== '\x1b[B') return;
      agentProcess = 'after';
      return moved;
    });
    f.sources.resumeProcess = async () => agentProcess;
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[1]!.key }, f.sources))
      .toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual(['\x1b[B']);
  });

  it('replaces a Codex query with verified Escape and bracketed paste only', async () => {
    const f = pane('codex', fixture('codex', 'resume-search'), (key) => {
      if (key === '\x1b') return codex;
      if (key === 'paste:second search') return fixture('codex', 'resume-search').map((line) => line.replace('example-missing', 'second search'));
    });
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'search', stamp: menu.stamp, query: 'second search' }, f.sources))
      .toMatchObject({ ok: true, screen: { resume: { query: 'second search' } } });
    expect(f.sends).toEqual(['\x1b', 'paste:second search']);
  });

  it('cancels Claude search mode and then the verified picker', async () => {
    const f = pane('claude', fixture('claude', 'resume-clear'), (key) => {
      if (key === '\x1b') return f.sends.length === 1 ? fixture('claude') : fixture('claude', 'input');
    });
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'cancel', stamp: menu.stamp }, f.sources))
      .toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sends).toEqual(['\x1b', '\x1b']);
  });
});

describe('Claude search transitions', () => {
  const edit = fixture('claude', 'resume-match');
  const browse = fixture('claude', 'resume-match-browse');

  it('verifies the browse state before resuming a matching conversation', async () => {
    const f = pane('claude', edit, (key) => key === '\x1b[B' ? browse : key === '\r' ? fixture('claude', 'input') : undefined);
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[0]!.key }, f.sources))
      .toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sends).toEqual(['\x1b[B', '\r']);
  });

  it('does not press Enter if leaving search mode changes the chosen row', async () => {
    const changed = browse.map((line) => line.replace('Write a guide for an example application', 'Another candidate'));
    const f = pane('claude', edit, (key) => key === '\x1b[B' ? changed : undefined);
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'select', stamp: menu.stamp, option: menu.entries[0]!.key }, f.sources))
      .toMatchObject({ ok: false, reason: 'stale' });
    expect(f.sends).toEqual(['\x1b[B']);
  });

  it('clears then exits search before closing the conversation picker', async () => {
    const f = pane('claude', edit, (key) => {
      if (key === '\x1b') return [fixture('claude', 'resume-clear'), fixture('claude'), fixture('claude', 'input')][f.sends.length - 1];
    });
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'cancel', stamp: menu.stamp }, f.sources))
      .toMatchObject({ ok: true, screen: { kind: 'idle' } });
    expect(f.sends).toEqual(['\x1b', '\x1b', '\x1b']);
  });

  it('replaces a query retained in browse mode without Escape', async () => {
    const f = pane('claude', browse, (key) => key === 'paste:another' ?
      fixture('claude', 'resume-search').map((line) => line.replace('example-missing', 'another')) : undefined);
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'search', stamp: menu.stamp, query: 'another' }, f.sources))
      .toMatchObject({ ok: true, screen: { resume: { query: 'another', canClear: true } } });
    expect(f.sends).toEqual(['paste:another']);
  });

  it('re-enters editing to clear a query retained in browse mode', async () => {
    const f = pane('claude', browse, (key) => key === 'paste:example' ? edit :
      key === '\x1b' ? fixture('claude', 'resume-clear') : undefined);
    const menu = await seen(f.sources);
    expect(await sessionAct('work', { kind: 'resume', op: 'search', stamp: menu.stamp, query: '' }, f.sources))
      .toMatchObject({ ok: true, screen: { resume: { query: '' } } });
    expect(f.sends).toEqual(['paste:example', '\x1b']);
  });
});

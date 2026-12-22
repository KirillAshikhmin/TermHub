import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as feed from '../src/transcript-feed.js';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'termhub-rich-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
const put = (name: string, rows: unknown[]) => {
  const file = join(dir, name);
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
};
const codex = (payload: unknown) => ({ type: 'response_item', payload });
const image = (data = 'aGVsbG8=') => ({ type: 'input_image', image_url: `data:image/png;base64,${data}` });
const output = (data: unknown = [image()]) => codex({ type: 'custom_tool_call_output', call_id: 'call1', output: data });
const call = codex({ type: 'custom_tool_call', call_id: 'call1', name: 'imagegen', input: 'draw' });
const cursor = (file: string, at = 0) => `${statSync(file).ino}:${at}`;
const pageOf = async (file: string, agent: feed.FileAgent, opts?: feed.FeedOptions) => {
  const page = await feed.readFeed(file, agent, opts);
  expect(page.ok).toBe(true);
  if (!page.ok) throw new Error(page.detail);
  return page;
};

describe('rich feed assets', () => {
  const exec = (id: string) => codex({ type: 'custom_tool_call', name: 'exec', call_id: id, input: 'image(await loadImage())' });
  const view = (path: string) => ({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ImageView', id: 'exec-random', path } } });
  const input = (text: string) => ({ type: 'input_text', text });
  const user = (...content: unknown[]) => codex({ type: 'message', role: 'user', content });
  const wrapped = (n: number, path: string, data?: string) => [
    input('<image name=[Image #' + n + '] path="' + path + '">'), image(data), input('</image>'),
  ];

  it('labels the Codex 0.179 exec result from ImageView even if the page starts at the output', async () => {
    const before = [exec('call1'), view('/private/tmp/cards-verified.png'), { type: 'token_usage_record' }];
    const file = put('viewed.jsonl', [...before, output([input('Script completed'), image()])]);
    const at = cursor(file, before.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 1, 0));
    const expected = { kind: 'image', name: 'cards-verified.png', ref: { cursor: at, index: 0 } };
    for (const opts of [{ limit: 1 }, { after: at, limit: 1 }, { around: at, limit: 2 }]) {
      const { entries } = await pageOf(file, 'codex', opts);
      const result = entries.find((e) => e.resultEntry);
      expect(result?.assets).toMatchObject([expected]);
      expect(JSON.stringify(result)).not.toMatch(/private|data:image/);
    }
    expect(await feed.readDetail(file, 'codex', cursor(file))).toMatchObject({ ok: true, assets: [expected] });
    expect(await feed.readAsset(file, 'codex', at, 0)).toMatchObject({ ok: true, data: 'aGVsbG8=' });
  });

  it('pairs multiple views in order, counting only images and preserving explicit names', async () => {
    const file = put('views.jsonl', [exec('call1'), view('/tmp/a.png'), view('/tmp/снимок 2.png'),
      output([{ ...image(), name: 'named.png' }, { type: 'audio', data: 'eA==' }, input('next'), image('eA==')])]);
    const { entries } = await pageOf(file, 'codex');
    const expected = [{ name: 'named.png' }, { kind: 'audio' }, { name: 'снимок 2.png', ref: { index: 2 } }];
    expect(entries.at(-1)?.assets).toMatchObject(expected);
    expect(await feed.readDetail(file, 'codex', cursor(file))).toMatchObject({ assets: expected });
  });

  it('uses the path of a direct view_image call when no ImageView event was recorded', async () => {
    const request = codex({ type: 'function_call', name: 'view_image', call_id: 'v', arguments: JSON.stringify({ path: '/private/tmp/direct.png' }) });
    const result = codex({ type: 'function_call_output', call_id: 'v', output: [image()] });
    const file = put('direct-view.jsonl', [request, result]);
    expect((await pageOf(file, 'codex', { limit: 1 })).entries[0].assets).toMatchObject([{ name: 'direct.png' }]);
    expect(await feed.readDetail(file, 'codex', cursor(file))).toMatchObject({ assets: [{ name: 'direct.png' }] });
  });

  it('does not borrow a filename from another call, a previous result or ambiguous views', async () => {
    const file = put('views-mismatch.jsonl', [
      exec('other'), view('/tmp/unrelated.png'), output(),
      exec('call1'), view('/tmp/a.png'), view('/tmp/b.png'), output(),
      exec('call1'), view('/tmp/stale.png'), output([input('no image')]), call, output(),
    ]);
    const { entries } = await pageOf(file, 'codex');
    expect(entries.flatMap(e => e.assets ?? []).map(a => a.name)).toEqual([undefined, undefined, undefined]);
  });

  it('Codex 0.179: pairs image wrappers with their own bytes and hides the transport tags and directories', async () => {
    const file = put('wrapped.jsonl', [user(
      ...wrapped(1, '/tmp/private/скрин 1.png'), ...wrapped(2, '/tmp/private/two.png', 'eA=='),
      input('Сравни [Image #1] и [Image #2]'),
    )]);
    const page = await pageOf(file, 'codex');
    expect(page.entries).toMatchObject([{ kind: 'human', text: 'Сравни [Image #1] и [Image #2]', assets: [
      { kind: 'image', name: 'скрин 1.png', ref: { cursor: cursor(file), index: 0 } },
      { kind: 'image', name: 'two.png', ref: { cursor: cursor(file), index: 1 } },
    ] }]);
    expect(JSON.stringify(page)).not.toMatch(/private|data:image|aGVsbG8=/);
    expect(await feed.readAsset(file, 'codex', cursor(file), 1, 0)).toMatchObject({ ok: true, data: 'eA==' });
  });

  it('keeps image-only messages, explicit names, literal examples and unwrapped images separate', async () => {
    const literal = '<image name=[Image #1] path="/tmp/example.png">';
    const file = put('image-only.jsonl', [user(...wrapped(1, '/tmp/one.png')),
      user(input(literal), input('example'), input('</image>'), image()),
      user(input(literal), { ...image(), name: 'explicit.png' }, input('</image>'), image()),
    ]);
    const { entries } = await pageOf(file, 'codex');
    expect(entries[0]).toMatchObject({ kind: 'human', text: '', assets: [{ name: 'one.png' }] });
    expect(entries[1].text).toBe(literal + '\nexample\n</image>');
    expect(entries[1].assets![0]).not.toHaveProperty('name');
    expect(entries[2].assets![0].name).toBe('explicit.png');
    expect(entries[2].assets![1]).not.toHaveProperty('name');
  });

  it('keeps media-only output visible when its call is outside the page and addresses the output bytes', async () => {
    const file = put('output.jsonl', [call, output()]);
    const page = await pageOf(file, 'codex', { limit: 1 });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ kind: 'tool', callId: 'call1', resultEntry: true,
      assets: [{ kind: 'image', mime: 'image/png', size: 5, ref: { cursor: cursor(file, Buffer.byteLength(JSON.stringify(call)) + 1), index: 0 } }] });
    expect(JSON.stringify(page)).not.toContain('aGVsbG8=');
    expect(await feed.readAsset(file, 'codex', page.entries[0].assets![0].ref!.cursor, 0, 0))
      .toEqual({ ok: true, mime: 'image/png', size: 5, offset: 0, data: 'aGVsbG8=', eof: true });
  });

  it('adds output assets to details using the output cursor, never the call cursor', async () => {
    const file = put('detail.jsonl', [call, output()]);
    const detail = await feed.readDetail(file, 'codex', cursor(file));
    expect(detail).toMatchObject({ ok: true, assets: [{ ref: { cursor: cursor(file, Buffer.byteLength(JSON.stringify(call)) + 1), index: 0 } }] });
    expect(JSON.stringify(detail)).not.toContain('aGVsbG8=');
  });

  it('preserves one global asset index across multiple Claude tool results and unsupported assets', async () => {
    const file = put('multi.jsonl', [{ type: 'user', uuid: 'multi', message: { content: [
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'not base64!' } }] },
      { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'audio', mimeType: 'audio/wav', data: 'YXVkaW8=' }] },
    ] } }]);
    const page = await pageOf(file, 'claude');
    expect(page.entries.map((e) => e.callId)).toEqual(['a', 'b']);
    expect(page.entries[0].assets?.[0]).toMatchObject({ unavailable: 'invalid' });
    expect(page.entries[1].assets?.[0]).toMatchObject({ kind: 'audio', ref: { cursor: cursor(file), index: 1 } });
    expect(await feed.readAsset(file, 'claude', cursor(file), 1, 0)).toMatchObject({ ok: true, data: 'YXVkaW8=' });
  });

  it('keeps media-only user messages and embedded text resources with safe metadata', async () => {
    const file = put('resources.jsonl', [{ type: 'user', uuid: 'u', message: { content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'aGVsbG8=' } },
      { type: 'resource', resource: { uri: 'file:///tmp/Отчёт 1.txt', mimeType: 'text/plain', text: 'Привет' } },
      { type: 'resource_link', uri: 'https://example.org/report.pdf', name: 'Report', mimeType: 'application/pdf' },
      { type: 'resource_link', uri: 'javascript:alert(1)', name: 'Unsafe' },
    ] } }]);
    const page = await pageOf(file, 'claude');
    expect(page.entries[0]).toMatchObject({ kind: 'human', assets: [
      { kind: 'image', ref: { index: 0 } }, { kind: 'resource', name: 'Отчёт 1.txt', mime: 'text/plain', size: 12, ref: { index: 1 } },
      { kind: 'resource', url: 'https://example.org/report.pdf' }, { kind: 'resource', unavailable: 'unsupported' },
    ] });
    expect(await feed.readAsset(file, 'claude', cursor(file), 1, 0)).toMatchObject({ ok: true, data: Buffer.from('Привет').toString('base64') });
    expect(await feed.readAsset(file, 'claude', cursor(file), 2, 0)).toMatchObject({ ok: false });
  });

  it('keeps assistant media visible when the only textual block is hidden thinking', async () => {
    const file = put('thinking-image.jsonl', [{ type: 'assistant', uuid: 'answer', message: { content: [
      { type: 'thinking', thinking: 'Reasoning' }, { type: 'image', data: 'eA==', mimeType: 'image/png' },
    ] } }]);
    const page = await pageOf(file, 'claude');
    expect(page.entries.find((entry) => entry.kind === 'agent')).toMatchObject({ assets: [{ kind: 'image', ref: { index: 0 } }] });
    expect(page.entries.find((entry) => entry.kind === 'thinking')).not.toHaveProperty('assets');
  });

  it('reads a >4 MiB media record with a separate bound and advances directly past that record', async () => {
    const data = Buffer.alloc(4 * 1024 * 1024 + 7, 2).toString('base64');
    const row = output([image(data)]);
    const before = [exec('call1'), view('/tmp/huge.png')];
    const start = before.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)) + 1, 0);
    const file = put('huge.jsonl', [...before, row, codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after' }] })]);
    const page = await pageOf(file, 'codex', { after: cursor(file, start), limit: 1 });
    expect(page.entries[0].assets?.[0]).toMatchObject({ name: 'huge.png', size: 4 * 1024 * 1024 + 7, ref: { cursor: cursor(file, start) } });
    expect(page.tail).toBe(cursor(file, start + Buffer.byteLength(JSON.stringify(row)) + 1));
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
    const next = await pageOf(file, 'codex', { after: page.tail });
    expect(next.entries.map((e) => e.text)).toEqual(['after']);
    expect(await feed.readAsset(file, 'codex', cursor(file, start), 0, 0)).toMatchObject({ ok: true, eof: false, data: Buffer.alloc(65536, 2).toString('base64') });
    let back = await pageOf(file, 'codex');
    for (let i = 0; i < 4 && !back.entries.some((e) => e.assets?.length); i++) back = await pageOf(file, 'codex', { before: back.head });
    expect(back.entries.find((e) => e.assets?.length)?.assets?.[0]).toMatchObject({ name: 'huge.png', size: 4 * 1024 * 1024 + 7 });
  });

  it('rejects stale and non-line cursors, invalid indices and offsets, and oversized media', async () => {
    const file = put('limits.jsonl', [output()]);
    for (const args of [[`${Number(statSync(file).ino) + 1}:0`, 0, 0], [cursor(file, 1), 0, 0], [cursor(file), -1, 0],
      [cursor(file), 0.1, 0], [cursor(file), Number.MAX_SAFE_INTEGER + 1, 0], [cursor(file), 0, -1],
      [cursor(file), 0, 0.5], [cursor(file), 0, Number.MAX_SAFE_INTEGER + 1], [cursor(file), 0, 6]] as const) {
      expect(await feed.readAsset(file, 'codex', ...args)).toMatchObject({ ok: false });
    }
    const large = put('too-large.jsonl', [output([image(Buffer.alloc(20 * 1024 * 1024 + 1).toString('base64'))])]);
    expect(await feed.readAsset(large, 'codex', cursor(large), 0, 0)).toMatchObject({ ok: false, reason: 'too-large' });
  });

  it('keeps an unavailable card for records beyond the raw-read bound, without reading arbitrary content into a page', async () => {
    const file = put('raw-too-large.jsonl', [output([image(Buffer.alloc(25 * 1024 * 1024).toString('base64'))])]);
    const page = await pageOf(file, 'codex', { after: cursor(file) });
    expect(page.entries[0]).toMatchObject({ assets: [{ kind: 'resource', unavailable: 'too-large' }] });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(4096);
    const paired = put('raw-too-large-paired.jsonl', [call, output([image(Buffer.alloc(25 * 1024 * 1024).toString('base64'))])]);
    const detail = await feed.readDetail(paired, 'codex', cursor(paired));
    expect(detail).toMatchObject({ ok: true, assets: [{ kind: 'resource', unavailable: 'too-large' }] });
    expect(detail).not.toHaveProperty('pending');
  });

  it('does not advance past an incomplete oversized media record while it is being written', async () => {
    const file = join(dir, 'still-writing.jsonl');
    const row = JSON.stringify(output([image(Buffer.alloc(4 * 1024 * 1024).toString('base64'))]));
    writeFileSync(file, row);
    const pending = await pageOf(file, 'codex', { after: cursor(file) });
    expect(pending.entries).toEqual([]);
    expect(pending.tail).toBe(cursor(file));
    writeFileSync(file, row + '\n');
    const completed = await pageOf(file, 'codex', { after: pending.tail });
    expect(completed.entries[0].assets?.[0].size).toBe(4 * 1024 * 1024);
  });

  it('uses every Claude result block to mark its own call and media result outcome', async () => {
    const file = put('result-states.jsonl', [{ type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'a', name: 'A', input: {} }, { type: 'tool_use', id: 'b', name: 'B', input: {} },
    ] } }, { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }] },
      { type: 'tool_result', tool_use_id: 'b', is_error: true, content: [{ type: 'image', data: 'eA==', mimeType: 'image/png' }] },
    ] } }]);
    const page = await pageOf(file, 'claude');
    expect(page.entries.filter((e) => e.callId === 'b').map((e) => e.result?.state)).toEqual(['failed', 'failed']);
  });

  it('keeps binary bodies out of stringified MCP output and reassembles non-aligned chunks exactly', async () => {
    const bytes = Buffer.alloc(100003);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const encoded = bytes.toString('base64');
    const file = put('mcp-json.jsonl', [call, output(JSON.stringify({ content: [{ type: 'video', mimeType: 'video/mp4', data: encoded }] }))]);
    const page = await pageOf(file, 'codex');
    const asset = page.entries.find((entry) => entry.resultEntry)!.assets![0];
    expect(asset).toMatchObject({ kind: 'video', mime: 'video/mp4', size: 100003 });
    const detail = await feed.readDetail(file, 'codex', cursor(file));
    expect(JSON.stringify(detail)).not.toContain(encoded.slice(0, 256));
    const chunks: Buffer[] = [];
    for (const offset of [0, 65536]) {
      const result = await feed.readAsset(file, 'codex', asset.ref!.cursor, 0, offset);
      expect(result.ok).toBe(true);
      if (result.ok) chunks.push(Buffer.from(result.data, 'base64'));
    }
    expect(Buffer.concat(chunks)).toEqual(bytes);
  });

  it('budgets escaped and non-ASCII metadata over many rows below the response ceiling', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ type: 'event_msg', ordinal: i, payload: { type: 'item_completed', item: {
      type: 'WebSearch', results: Array.from({ length: 12 }, (_, n) => ({ ref_id: `turn${i}search${n}`, title: '\\"界'.repeat(120), snippet: '界'.repeat(800) })),
    } } }));
    const file = put('metadata-budget.jsonl', rows);
    const page = await pageOf(file, 'codex', { limit: 1000 });
    expect(page.entries.length).toBeGreaterThan(1);
    expect(page.bof).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  });
});

describe('normalized transcript activity and sources', () => {
  const parse = (payload: unknown) => feed.parseLine(JSON.stringify(codex(payload)), 'codex');
  it('emits replacement plan snapshots and Claude task deltas without inventing IDs', () => {
    expect(parse({ type: 'function_call', call_id: 'plan', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'Ship', status: 'in_progress' }] }) }))
      .toMatchObject({ activity: [{ kind: 'plan', items: [{ text: 'Ship', status: 'in_progress' }] }] });
    const claude = (name: string, input: unknown) => feed.parseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task', name, input }] } }), 'claude');
    expect(claude('TodoWrite', { todos: [{ content: 'Read', status: 'completed', activeForm: 'Reading' }] }))
      .toMatchObject({ activity: [{ kind: 'plan', items: [{ text: 'Read', status: 'completed', activeForm: 'Reading' }] }] });
    expect(claude('TaskUpdate', { task_id: '17', status: 'deleted', active_form: 'Done', addBlockedBy: ['16'] }))
      .toMatchObject({ activity: [{ kind: 'task', id: '17', status: 'deleted', activeForm: 'Done', blockedBy: ['16'] }] });
    expect(claude('TaskCreate', { subject: 'New' })?.activity).toBeUndefined();
    expect(feed.parseLine(JSON.stringify({ type: 'user', uuid: 'task-result', toolUseResult: { task: { id: '19', subject: 'New' } }, message: { content: [{ type: 'tool_result', tool_use_id: 'create', content: '{}' }] } }), 'claude'))
      .toMatchObject({ activity: [{ kind: 'task', id: '19', subject: 'New' }] });
  });

  it('reads actual SubAgentActivity and agent_message and does not complete an agent after wait', () => {
    const event = (item: unknown) => feed.parseLine(JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item } }), 'codex');
    expect(event({ type: 'SubAgentActivity', id: 'event', kind: 'interrupted', agent_thread_id: 'thread', agent_path: '/root/research', model: 'gpt-x' }))
      .toMatchObject({ activity: [{ kind: 'agent', id: 'thread', name: '/root/research', parent: '/root', status: 'interrupted', model: 'gpt-x' }] });
    expect(parse({ type: 'agent_message', id: 'delivery1', author: '/root/research', recipient: '/root', content: [{ type: 'input_text', text: 'Evidence' }] }))
      .toMatchObject({ id: 'delivery1', kind: 'note', note: 'agent-message', from: '/root/research', text: 'Evidence', activity: [{ kind: 'agent-message', author: '/root/research', recipient: '/root', text: 'Evidence' }] });
    expect(event({ type: 'CollabAgentToolCall', id: 'wait1', tool: 'wait', status: 'completed', receiver_thread_ids: ['thread'], agents_states: {} })?.activity)
      .toBeUndefined();
  });

  it('normalizes explicit collaboration states and Claude lifecycle events using stable agent IDs', () => {
    const event = feed.parseLine(JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'CollabAgentToolCall', tool: 'wait', status: 'completed', agents_states: { thread: { status: 'errored', message: 'failed' } },
    } } }), 'codex');
    expect(event).toMatchObject({ activity: [{ kind: 'agent', id: 'thread', status: 'failed' }] });
    const launched = feed.parseLine(JSON.stringify({ type: 'user', uuid: 'launch', toolUseResult: {
      isAsync: true, status: 'async_launched', agentId: 'agent-1', description: 'Research', resolvedModel: 'claude',
    }, message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: 'Async agent launched.' }] } }), 'claude');
    expect(launched).toMatchObject({ activity: [{ kind: 'agent', id: 'agent-1', name: 'Research', status: 'started', model: 'claude' }] });
    const done = feed.parseLine(JSON.stringify({ type: 'user', uuid: 'done', message: { content: '<task-notification><task-id>agent-1</task-id><summary>Agent "Research" finished</summary></task-notification>' } }), 'claude');
    expect(done).toMatchObject({ activity: [{ kind: 'agent', id: 'agent-1', name: 'Research', status: 'completed' }] });
  });

  it('bounds source/plan strings and row metadata without dropping a whole oversized plan', async () => {
    const plan = codex({ type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: Array.from({ length: 200 }, () => ({ step: '界'.repeat(10000), status: 'pending' })) }) });
    const file = put('large-plan.jsonl', [plan]);
    const page = await pageOf(file, 'codex');
    const activity = page.entries[0].activity?.[0];
    expect(activity?.kind).toBe('plan');
    if (activity?.kind === 'plan') expect(activity.items.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128 * 1024);
  });

  it('preserves source ref IDs, missing URLs, and blocks unsafe schemes with bounded metadata', async () => {
    const file = put('sources.jsonl', [{ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', results: [
      { type: 'text_result', ref_id: 'turn1search0', title: 'Page', url: 'https://example.org/a' },
      { type: 'text_result', ref_id: 'turn1view1', title: 'No URL' },
      { type: 'text_result', ref_id: 'turn1view2', title: 'Bad', url: 'javascript:alert(1)' },
    ] } } }]);
    const page = await pageOf(file, 'codex');
    expect(page.entries[0].sources).toEqual([{ id: 'turn1search0', title: 'Page', url: 'https://example.org/a' }, { id: 'turn1view1', title: 'No URL' }, { id: 'turn1view2', title: 'Bad' }]);
    expect(feed.weigh(page.entries[0])).toBeGreaterThan(feed.weigh({ ...page.entries[0], sources: undefined }));
  });
});

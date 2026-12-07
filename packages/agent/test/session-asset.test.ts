import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import * as session from '../src/session-feed.js';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'termhub-session-asset-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('resolves parent-chain assets, rejects unrelated transcripts and keeps the session binding', async () => {
  const parent = join(dir, 'rollout-parent.jsonl');
  const child = join(dir, 'rollout-child.jsonl');
  const other = join(dir, 'rollout-other.jsonl');
  const meta = (id: string, parent?: string) => JSON.stringify({ type: 'session_meta', payload: { id, ...(parent ? { forked_from_id: parent } : {}) } }) + '\n';
  const image = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,eA==' }] } }) + '\n';
  writeFileSync(parent, meta('parent') + image);
  writeFileSync(child, meta('child', 'parent'));
  writeFileSync(other, meta('other') + image);
  const sources: Partial<session.SessionFeedSources> = { home: dir, activePane: async (name) => name === 'work' ? 'work:@1.%1' : undefined,
    resolve: async () => ({ ok: true, agent: 'codex', files: [child], complete: false, live: true }), sessionFiles: async () => [other, parent, child] };
  expect(await session.sessionAsset('work', `${statSync(parent).ino}:${Buffer.byteLength(meta('parent'))}`, 0, 0, sources))
    .toMatchObject({ ok: true, data: 'eA==' });
  expect(await session.sessionAsset('work', `${statSync(other).ino}:${Buffer.byteLength(meta('other'))}`, 0, 0, sources))
    .toMatchObject({ ok: false, reason: 'cursor-stale' });
  expect(await session.sessionAsset('someone-else', `${statSync(parent).ino}:0`, 0, 0, sources)).toMatchObject({ ok: false });
});

it('opencode: байты вложения из базы по курсору беседы', async () => {
  const dbFile = join(dir, 'opencode.db');
  const conn = new DatabaseSync(dbFile);
  conn.exec(
    'CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, ' +
      'seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)',
  );
  const part = {
    type: 'tool', id: 'a', name: 'read',
    state: { status: 'completed', input: { path: '/tmp/x.png' }, content: [{ type: 'file', uri: 'data:image/png;base64,eA==', mime: 'image/png', name: '/tmp/x.png' }] },
  };
  conn.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'msg_1', 'ses_oc', 'assistant', 4, 1, 2, JSON.stringify({ time: { created: 1, completed: 2 }, content: [part] }),
  );
  conn.close();
  const sources: Partial<session.SessionFeedSources> = {
    home: dir,
    activePane: async (name) => name === 'work' ? 'work:@1.%1' : undefined,
    resolve: async () => ({ ok: true, agent: 'opencode', files: [dbFile], session: 'ses_oc', complete: false, live: true }),
  };
  expect(await session.sessionAsset('work', 'ses_oc:4', 0, 0, sources)).toMatchObject({ ok: true, mime: 'image/png', size: 1, data: 'eA==', eof: true });
  expect(await session.sessionAsset('work', 'ses_oc:4', 2, 0, sources)).toMatchObject({ ok: false, reason: 'asset-unavailable' });
});

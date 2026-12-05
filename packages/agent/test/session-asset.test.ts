import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

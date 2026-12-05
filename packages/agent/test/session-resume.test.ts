import { describe, expect, it } from 'vitest';
import { sessionResume } from '../src/session-feed.js';
import type { TranscriptResult } from '../src/agent-transcript.js';

const uuid = '12345678-1234-1234-1234-123456789abc';
const located: TranscriptResult = { ok: true, agent: 'codex', live: true, complete: true, files: ['/untrusted/name.jsonl'], resume: { provider: 'codex', id: uuid } };
const sources = (found: TranscriptResult) => ({ activePane: async () => 'work:@1.%1', resolve: async () => found });

describe('session resume identity', () => {
  it('returns only the resolver-verified exact resume descriptor of a live panel', async () => {
    expect(await sessionResume('work', sources(located))).toEqual({ provider: 'codex', id: uuid });
    expect(await sessionResume('work', sources({ ...located, live: false }))).toBeUndefined();
    expect(await sessionResume('work', sources({ ...located, resume: { provider: 'claude', id: uuid } }))).toBeUndefined();
  });
  it('does not guess a conversation from a transcript filename or unavailable lookup', async () => {
    expect(await sessionResume('work', sources({ ...located, files: [`/tmp/${uuid}.jsonl`], resume: undefined }))).toBeUndefined();
    expect(await sessionResume('work', { activePane: async () => { throw new Error('unavailable'); } })).toBeUndefined();
    expect(await sessionResume('work', sources({ ok: false, reason: 'no-transcript', detail: 'new agent', agent: 'codex' }))).toBeUndefined();
  });
});

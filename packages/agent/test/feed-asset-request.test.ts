import { describe, expect, it } from 'vitest';
import { feedPage, wantsDetail } from '../src/feed-request.js';

const unused = async () => { throw new Error('wrong reader'); };
describe('asset feed request routing', () => {
  it('normalizes LAN numbers and relay numbers to identical chunk requests', async () => {
    const reader = async (session: string, cursor: string, index: number, offset: number) => ({ ok: true as const, mime: 'text/plain', size: 9, data: `${session}/${cursor}/${index}/${offset}`, offset, eof: true });
    const lan = await feedPage(unused, { session: 'work', asset: '1:2', index: '3', offset: '4' }, undefined, undefined, reader);
    const relay = await feedPage(unused, { session: 'work', asset: '1:2', index: 3, offset: 4 }, undefined, undefined, reader);
    expect(lan).toEqual(relay);
    expect(lan).toMatchObject({ ok: true, data: 'work/1:2/3/4' });
    expect(wantsDetail({ asset: '1:2' })).toBe(true);
  });
  it('rejects invalid indices before reading any bytes', async () => {
    for (const index of [undefined, '', null, true, -1, 0.1, '0.5', '1e999', Number.MAX_SAFE_INTEGER + 1]) {
      expect(await feedPage(unused, { session: 'work', asset: '1:2', index }, undefined, undefined, unused))
        .toMatchObject({ ok: false, reason: 'invalid-request' });
    }
  });
  it('uses exactly the same precedence for permissions and dispatch, even with a missing reader', async () => {
    expect(wantsDetail({ usage: true, detail: '1:2', asset: '1:2' })).toBe(false);
    expect(await feedPage(unused, { usage: true, detail: '1:2', asset: '1:2' }, undefined, unused, unused))
      .toMatchObject({ ok: false, reason: 'unknown-format' });
    expect(await feedPage(unused, { detail: '1:2', asset: '1:2', index: 0 }, undefined, async () => ({ ok: true, output: 'detail' }), unused))
      .toEqual({ ok: true, output: 'detail' });
    expect(wantsDetail({ detail: '', asset: '' })).toBe(false);
  });
});

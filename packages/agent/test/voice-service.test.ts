import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceService } from '../src/voice-service.js';
import { VOICE_CHUNK_BYTES, VOICE_MAX_BYTES } from '@termhub/protocol/voice';

const services: VoiceService[] = [];
afterEach(() => services.splice(0).forEach((s) => s.close()));
function fixture() {
  const place = { agent: 'codex' as 'codex' | 'claude', stamp: 'pane-1' };
  const transcribe = vi.fn(async () => 'Привет');
  const credentials = vi.fn(async () => undefined);
  const service = new VoiceService({ lookup: async () => ({ ...place }), credentials, transcribe });
  services.push(service);
  const request = (op: string, fields: Record<string, unknown> = {}, owner = 'owner') => service.handle(owner, { session: 'chat', agent: 'codex', op, ...fields });
  return { place, transcribe, credentials, service, request };
}
function wav() {
  const b = Buffer.alloc(44 + 3200);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40);
  return b;
}
async function upload(f: ReturnType<typeof fixture>) {
  const audio = wav();
  const check = await f.request('check');
  expect(check).toMatchObject({ ok: true, agent: 'codex', stamp: 'pane-1' });
  const start = await f.request('start', { stamp: 'pane-1', size: audio.length, language: 'ru' });
  if (!start.ok || !start.upload) throw new Error('no upload');
  expect(await f.request('append', { upload: start.upload, offset: 0, data: audio.toString('base64') })).toMatchObject({ ok: true, offset: audio.length });
  return start.upload;
}
describe('native dictation ownership and limits', () => {
  it('does not create an upload after its client disconnects during lookup', async () => {
    let resolve!: (value: { agent: 'codex'; stamp: string }) => void;
    const service = new VoiceService({ lookup: () => new Promise((r) => { resolve = r; }), credentials: async () => undefined, transcribe: async () => '' });
    services.push(service);
    const pending = service.handle('gone', { session: 'chat', agent: 'codex', op: 'start', stamp: 'pane', size: 100, language: 'ru' });
    service.cancelOwner('gone'); resolve({ agent: 'codex', stamp: 'pane' });
    expect(await pending).toEqual({ ok: false, reason: 'cancelled' });
  });
  it('calls exclusively the provider verified in this session', async () => {
    const f = fixture(); const id = await upload(f);
    expect(await f.request('finish', { upload: id })).toEqual({ ok: true, agent: 'codex', text: 'Привет' });
    expect(f.transcribe).toHaveBeenCalledOnce();
    expect(f.transcribe.mock.calls[0]?.[0]).toBe('codex');
  });
  it('never substitutes Codex for a Claude session or a failed Claude service', async () => {
    const f = fixture(); f.place.agent = 'claude';
    expect(await f.request('check')).toEqual({ ok: false, reason: 'changed' });
    expect(f.credentials).not.toHaveBeenCalled();
    f.credentials.mockRejectedValue(new Error('secret token must not escape'));
    expect(await f.request('check', { agent: 'claude' })).toEqual({ ok: false, reason: 'unavailable' });
    expect(f.transcribe).not.toHaveBeenCalled();
  });
  it('rejects a changed pane before upload and before contacting the provider', async () => {
    const f = fixture();
    expect(await f.request('start', { stamp: 'old', size: 100, language: 'ru' })).toMatchObject({ ok: false, reason: 'changed' });
    const id = await upload(f); f.place.stamp = 'pane-2';
    expect(await f.request('finish', { upload: id })).toMatchObject({ ok: false, reason: 'changed' });
    expect(f.transcribe).not.toHaveBeenCalled();
  });
  it('isolates owners and rejects incomplete or out-of-order chunks', async () => {
    const f = fixture(); const id = await upload(f);
    expect(await f.request('finish', { upload: id }, 'stranger')).toMatchObject({ ok: false, reason: 'expired' });
    expect(await f.request('append', { upload: id, offset: 0, data: 'AA==' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(f.transcribe).not.toHaveBeenCalled();
  });
  it('rejects oversized recordings and chunks without retaining them', async () => {
    const f = fixture();
    expect(await f.request('start', { stamp: 'pane-1', size: VOICE_MAX_BYTES + 1, language: 'ru' })).toMatchObject({ ok: false, reason: 'limit' });
    const id = await upload(f);
    expect(await f.request('append', { upload: id, offset: 3244, data: Buffer.alloc(VOICE_CHUNK_BYTES + 1).toString('base64') })).toMatchObject({ ok: false, reason: 'limit' });
  });
  it('aborts active transcription on disconnect and suppresses a late result', async () => {
    const f = fixture(); const id = await upload(f);
    let done!: (text: string) => void;
    f.transcribe.mockImplementation((_agent, _wav, _lang, signal) => new Promise<string>((r) => { done = r; expect(signal.aborted).toBe(false); }));
    const pending = f.request('finish', { upload: id });
    await vi.waitFor(() => expect(f.transcribe).toHaveBeenCalledOnce());
    f.service.cancelOwner('owner'); done('late');
    expect(await pending).toMatchObject({ ok: false, reason: 'cancelled' });
  });
  it('discards a result if the selected model changed during recognition', async () => {
    const f = fixture(); const id = await upload(f);
    f.transcribe.mockImplementation(async () => { f.place.stamp = 'new-model'; return 'old prompt'; });
    expect(await f.request('finish', { upload: id })).toEqual({ ok: false, reason: 'changed' });
  });
  it('rejects malformed WAV before contacting a provider', async () => {
    const f = fixture();
    const start = await f.request('start', { stamp: 'pane-1', size: 100, language: 'en' });
    if (!start.ok) throw new Error('start');
    await f.request('append', { upload: start.upload, offset: 0, data: Buffer.alloc(100).toString('base64') });
    expect(await f.request('finish', { upload: start.upload })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(f.transcribe).not.toHaveBeenCalled();
  });
});

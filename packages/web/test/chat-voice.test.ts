// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountVoice, insertDictation } from '../src/chat-voice';
import type { Transport } from '../src/transport';
import type { RecordVoice } from '../src/voice-audio';
import type { VoiceAgent, VoiceRequest, VoiceResult } from '@termhub/protocol/voice';
vi.mock('../src/capabilities', () => ({ whenCap: async () => true }));
const handles: Array<{ teardown(): void }> = [];
afterEach(() => { handles.splice(0).forEach((h) => h.teardown()); document.body.replaceChildren(); });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function fixture() {
  const root = document.createElement('div'), row = document.createElement('div'), field = document.createElement('textarea');
  row.append(field); root.append(row); document.body.append(root);
  let agent: VoiceAgent = 'codex'; let allowed = true;
  const stop = vi.fn(async () => new Blob([new Uint8Array(30_000)], { type: 'audio/wav' }));
  const cancel = vi.fn();
  const record = vi.fn<RecordVoice>(async () => ({ stop, cancel }));
  const voice = vi.fn(async (req: VoiceRequest): Promise<VoiceResult> => {
    if (req.op === 'check') return { ok: true, agent: req.agent, stamp: 'stamp' };
    if (req.op === 'start') return { ok: true, agent: req.agent, upload: 'upload', offset: 0 };
    if (req.op === 'finish') return { ok: true, agent: req.agent, text: 'Новый текст' };
    return { ok: true, agent: req.agent, offset: req.op === 'append' ? req.offset + atob(req.data).length : 0 };
  });
  const changed = vi.fn();
  const handle = mountVoice({ root, row, field, session: 'chat', transport: { voice } as unknown as Transport, provider: () => agent, allowed: () => allowed, changed, busyChanged: () => {}, submit: () => {}, record });
  handles.push(handle);
  return { handle, field, voice, record, stop, cancel, changed, setAgent: (next: VoiceAgent) => { agent = next; handle.refresh(); }, disable: () => { allowed = false; handle.refresh(); }, mic: () => root.querySelector<HTMLButtonElement>('.th-composer__mic')! };
}
describe('voice composer', () => {
  it('records only after a gesture, uploads short chunks and inserts text without sending', async () => {
    const f = fixture(); f.field.value = 'Черновик'; await flush();
    expect(f.record).not.toHaveBeenCalled();
    f.mic().click(); await flush(); expect(f.record).toHaveBeenCalledOnce();
    expect(f.handle.busy()).toBe(true); f.mic().click();
    await vi.waitFor(() => expect(f.field.value).toContain('Новый текст'));
    expect(f.field.value).toContain('Черновик'); expect(f.changed).toHaveBeenCalledOnce();
    const requests = f.voice.mock.calls.map(([r]) => r);
    expect(requests.every((r) => r.agent === 'codex')).toBe(true);
    expect(requests.filter((r) => r.op === 'append')).toHaveLength(3);
    expect(requests.filter((r) => r.op === 'append').every((r) => r.op !== 'append' || atob(r.data).length <= 12288)).toBe(true);
    expect(f.handle.busy()).toBe(false);
  });
  it('never calls Codex when a Claude login fails', async () => {
    const f = fixture(); f.setAgent('claude'); f.voice.mockResolvedValue({ ok: false, reason: 'login-expired' }); await flush();
    f.mic().click(); await flush();
    expect(f.voice.mock.calls.every(([r]) => r.agent === 'claude')).toBe(true);
    expect(f.field.value).toBe(''); expect(f.cancel).toHaveBeenCalled();
  });
  it('cancels on provider changes and never inserts an old transcription', async () => {
    const f = fixture(); await flush(); f.mic().click(); await flush();
    let finish!: (result: VoiceResult) => void;
    f.voice.mockImplementation(async (req) => req.op === 'finish' ? new Promise((r) => { finish = r; }) : { ok: true, agent: req.agent, upload: 'upload', offset: req.op === 'append' ? req.offset + atob(req.data).length : 0 });
    f.mic().click(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    f.setAgent('claude'); finish({ ok: true, agent: 'codex', text: 'wrong chat' }); await flush();
    expect(f.field.value).toBe('');
    expect(f.voice.mock.calls.some(([r]) => r.op === 'cancel' && r.agent === 'codex')).toBe(true);
  });
  it('stops capture on disable and disposes a microphone granted after cancellation', async () => {
    const f = fixture(); let ready!: (value: { stop: typeof f.stop; cancel: typeof f.cancel }) => void;
    f.record.mockImplementation(() => new Promise((r) => { ready = r; })); await flush();
    f.mic().click(); await flush(); f.disable(); ready({ stop: f.stop, cancel: f.cancel }); await flush();
    expect(f.cancel).toHaveBeenCalled(); expect(f.handle.busy()).toBe(false);
  });
  it('keeps edits made while transcription is pending', () => {
    expect(insertDictation('Changed draft', 'Old draft', 0, 0, 'voice')).toBe('Changed draft voice');
    expect(insertDictation('one two', 'one two', 4, 7, 'three')).toBe('one three');
  });
  it('closes the microphone at the limit even while the service check is pending', async () => {
    const f = fixture(); let limit!: () => void; let checked!: (result: VoiceResult) => void;
    f.record.mockImplementation(async (_signal, onLimit) => { limit = onLimit; return { stop: f.stop, cancel: f.cancel }; });
    f.voice.mockImplementation(() => new Promise((r) => { checked = r; }));
    await flush(); f.mic().click(); await flush(); limit();
    expect(f.handle.busy()).toBe(false); expect(f.cancel).toHaveBeenCalled();
    checked({ ok: true, agent: 'codex', stamp: 'late' }); await flush();
    expect(f.handle.busy()).toBe(false); expect(f.field.value).toBe('');
  });
});

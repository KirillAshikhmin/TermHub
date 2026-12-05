// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { recordVoice } from '../src/voice-audio';
const controllers: AbortController[] = [];
afterEach(() => { controllers.splice(0).forEach((c) => c.abort()); vi.unstubAllGlobals(); });
function fixture() {
  let loaded!: () => void;
  const loading = new Promise<void>((r) => { loaded = r; });
  const close = vi.fn(async () => {});
  class Context {
    sampleRate = 48000;
    destination = {};
    audioWorklet = { addModule: () => loading };
    resume = async () => {};
    close = close;
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  }
  class Worklet {
    port = { onmessage: null, postMessage() {}, close() {} };
    connect() {} disconnect() {} addEventListener() {}
  }
  const track = { readyState: 'live', stop: vi.fn(), addEventListener: vi.fn() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const media = vi.fn(async () => stream);
  vi.stubGlobal('AudioContext', Context); vi.stubGlobal('AudioWorkletNode', Worklet); vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: media } });
  const control = new AbortController(); controllers.push(control);
  return { loaded, close, track, stream, media, control };
}
it('stops a microphone granted after the recording was cancelled', async () => {
  const f = fixture(); let grant!: (stream: typeof f.stream) => void;
  f.media.mockImplementation(() => new Promise((r) => { grant = r; }));
  const pending = recordVoice(f.control.signal, () => {}, () => {});
  f.control.abort(); grant(f.stream);
  await expect(pending).rejects.toThrow(); expect(f.track.stop).toHaveBeenCalled(); expect(f.close).toHaveBeenCalled();
});
it('does not show recording when the microphone ended while its module loaded', async () => {
  const f = fixture();
  const pending = recordVoice(f.control.signal, () => {}, () => {});
  await Promise.resolve(); f.track.readyState = 'ended'; f.loaded();
  await expect(pending).rejects.toThrow('microphone'); expect(f.close).toHaveBeenCalled();
});

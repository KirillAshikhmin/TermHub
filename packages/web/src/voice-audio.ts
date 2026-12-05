import { VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE } from '@termhub/protocol/voice';
import { microphoneLevel } from './voice-wave';

export interface VoiceRecording { stop(): Promise<Blob>; cancel(): void }
export type RecordVoice = (signal: AbortSignal, onLimit: () => void, onInterrupted: () => void, onLevel?: (level: number) => void) => Promise<VoiceRecording>;

export function encodeVoiceWav(chunks: Float32Array[], rate: number): Blob {
  const length = chunks.reduce((n, chunk) => n + chunk.length, 0);
  if (!Number.isFinite(rate) || rate < 8000 || rate > 192000 || length < rate / 10 || length > rate * VOICE_MAX_SECONDS) throw new Error('empty');
  const input = new Float32Array(length); let offset = 0;
  for (const chunk of chunks) { input.set(chunk, offset); offset += chunk.length; }
  const count = Math.floor(length * VOICE_SAMPLE_RATE / rate);
  const bytes = new ArrayBuffer(44 + count * 2); const view = new DataView(bytes);
  const ascii = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  ascii(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, VOICE_SAMPLE_RATE, true); view.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i++) {
    const at = i * rate / VOICE_SAMPLE_RATE, left = Math.floor(at), fraction = at - left;
    const sample = input[left]! * (1 - fraction) + input[Math.min(left + 1, length - 1)]! * fraction;
    const clipped = Math.max(-1, Math.min(1, Number.isFinite(sample) ? sample : 0));
    view.setInt16(44 + i * 2, clipped < 0 ? Math.round(clipped * 32768) : Math.round(clipped * 32767), true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

/** Создание/resume контекста происходит прямо в обработчике жеста пользователя. */
export const recordVoice: RecordVoice = async (signal, onLimit, onInterrupted, onLevel) => {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') throw new Error('browser');
  signal.throwIfAborted();
  const context = new AudioContext();
  const resumed = context.resume(); void resumed.catch(() => undefined);
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let disposed = false, stopping = false, limited = false;
  let count = 0;
  const chunks: Float32Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushed: (() => void) | undefined;
  const cleanup = (): void => {
    if (disposed) return;
    disposed = true; clearTimeout(timer); signal.removeEventListener('abort', cleanup);
    stream?.getTracks().forEach((track) => track.stop()); source?.disconnect(); node?.disconnect();
    if (node) { node.port.onmessage = null; node.port.close(); }
    void context.close().catch(() => undefined); flushed?.();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  const limit = (): void => { if (!limited && !disposed && !stopping) { limited = true; onLimit(); } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
    if (disposed || signal.aborted) { stream.getTracks().forEach((track) => track.stop()); throw new Error('cancelled'); }
    if (!context.audioWorklet) throw new Error('browser');
    await context.audioWorklet.addModule(new URL('./voice-worklet.js?no-inline', import.meta.url).href);
    await resumed; signal.throwIfAborted();
    if (!stream.getAudioTracks().length || stream.getAudioTracks().some((track) => track.readyState !== 'live')) throw new Error('microphone');
    source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context, 'termhub-voice');
    node.port.onmessage = (event: MessageEvent<{ samples?: Float32Array; done?: boolean }>) => {
      if (disposed) return;
      if (event.data.samples instanceof Float32Array) {
        const remaining = context.sampleRate * VOICE_MAX_SECONDS - count;
        const samples = event.data.samples.subarray(0, remaining);
        onLevel?.(microphoneLevel(samples));
        if (samples.length) { chunks.push(samples); count += samples.length; }
        if (count >= context.sampleRate * VOICE_MAX_SECONDS) limit();
      }
      if (event.data.done) flushed?.();
    };
    stream.getAudioTracks().forEach((track) => track.addEventListener('ended', () => { if (!disposed && !stopping) { cleanup(); onInterrupted(); } }, { once: true }));
    node.addEventListener('processorerror', () => { if (!disposed && !stopping) { cleanup(); onInterrupted(); } });
    source.connect(node); node.connect(context.destination);
    timer = setTimeout(limit, VOICE_MAX_SECONDS * 1000);
    return {
      cancel: () => { cleanup(); chunks.length = 0; },
      stop: async () => {
        if (disposed || stopping) throw new Error('cancelled');
        stopping = true; clearTimeout(timer); stream?.getTracks().forEach((track) => track.stop());
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(resolve, 250);
          flushed = () => { clearTimeout(timeout); resolve(); };
          node!.port.postMessage('stop');
        });
        try { signal.throwIfAborted(); return encodeVoiceWav(chunks, context.sampleRate); }
        finally { cleanup(); chunks.length = 0; }
      },
    };
  } catch (error) { cleanup(); throw error; }
};

import { createHash, randomUUID } from 'node:crypto';
import { VOICE_CHUNK_BYTES, VOICE_MAX_BYTES, VOICE_TEXT_BYTES, voiceProviderFor, type VoiceProvider, type VoiceLanguage, type VoiceResult } from '@termhub/protocol/voice';
import { readVoiceCredential, VoiceError } from './voice-auth.js';
import { pcmFromWav, transcribeNative } from './voice-providers.js';
import { capturePane } from './pane-io.js';
import { sessionLive } from './agent-live.js';
import { isExistingSessionName, isSessionEndedError } from './tmux-session.js';

interface Place { agent: VoiceProvider; stamp: string }
interface Sources {
  lookup(session: string): Promise<Place>;
  credentials(agent: VoiceProvider): Promise<unknown>;
  transcribe(agent: VoiceProvider, wav: Buffer, language: VoiceLanguage, signal: AbortSignal): Promise<string>;
}
interface Upload extends Place {
  owner: string; session: string; language: VoiceLanguage; size: number; offset: number;
  chunks: Buffer[]; controller: AbortController; timer: ReturnType<typeof setTimeout>; processing: boolean;
}
export interface VoiceHandler {
  handle(owner: string, raw: Record<string, unknown>): Promise<VoiceResult>;
  cancelOwner(owner: string): void;
  close(): void;
}

export class VoiceService implements VoiceHandler {
  private uploads = new Map<string, Upload>();
  private pending = new Map<string, AbortController>();
  private closed = false;
  constructor(private readonly src: Sources) {}
  private remove(id: string): void {
    const up = this.uploads.get(id);
    if (!up) return;
    this.uploads.delete(id); clearTimeout(up.timer); up.controller.abort(); up.chunks.length = 0;
  }
  cancelOwner(owner: string): void {
    this.pending.get(owner)?.abort();
    for (const [id, up] of this.uploads) if (up.owner === owner) this.remove(id);
  }
  close(): void { this.closed = true; for (const call of this.pending.values()) call.abort(); for (const id of this.uploads.keys()) this.remove(id); }
  private touch(id: string, up: Upload, ms = 30_000): void {
    clearTimeout(up.timer); up.timer = setTimeout(() => this.remove(id), ms); up.timer.unref?.();
  }
  async handle(owner: string, raw: Record<string, unknown>): Promise<VoiceResult> {
    let pending: AbortController | undefined;
    try {
      if (this.closed) throw new VoiceError('cancelled');
      if (typeof raw.session !== 'string' || !isExistingSessionName(raw.session) || (raw.agent !== 'claude' && raw.agent !== 'codex' && raw.agent !== 'deepseek')) throw new VoiceError('invalid');
      const session = raw.session, agent = raw.agent;
      const success = { ok: true, agent } as const;
      if (raw.op === 'check' || raw.op === 'start') {
        if (this.pending.has(owner) || this.pending.size >= 8) throw new VoiceError('busy');
        pending = new AbortController(); this.pending.set(owner, pending);
        const place = await this.src.lookup(session);
        if (place.agent !== agent || (raw.op === 'start' && place.stamp !== raw.stamp)) throw new VoiceError('changed');
        await this.src.credentials(agent);
        if (this.closed || pending.signal.aborted) throw new VoiceError('cancelled');
        if (raw.op === 'check') return { ...success, stamp: place.stamp };
        if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 46) throw new VoiceError('invalid');
        if (raw.size > VOICE_MAX_BYTES) throw new VoiceError('limit');
        if (raw.language !== 'ru' && raw.language !== 'en') throw new VoiceError('invalid');
        if (this.uploads.size >= 8 || [...this.uploads.values()].some((up) => up.owner === owner)) throw new VoiceError('busy');
        const id = randomUUID();
        const up: Upload = { ...place, owner, session, language: raw.language, size: raw.size, offset: 0, chunks: [], controller: new AbortController(), timer: undefined!, processing: false };
        this.uploads.set(id, up); this.touch(id, up);
        return { ...success, upload: id, offset: 0 };
      }
      const id = typeof raw.upload === 'string' ? raw.upload : '';
      const up = this.uploads.get(id);
      if (!up || up.owner !== owner || up.session !== session || up.agent !== agent) throw new VoiceError('expired');
      if (raw.op === 'cancel') { this.remove(id); return success; }
      if (up.processing) throw new VoiceError('busy');
      if (raw.op === 'append') {
        if (typeof raw.data !== 'string' || raw.data.length > Math.ceil(VOICE_CHUNK_BYTES / 3) * 4) throw new VoiceError('limit');
        if (!raw.data || raw.offset !== up.offset || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw.data)) throw new VoiceError('invalid');
        const bytes = Buffer.from(raw.data, 'base64');
        if (!bytes.length || bytes.length > VOICE_CHUNK_BYTES || bytes.length + up.offset > up.size) throw new VoiceError('limit');
        up.chunks.push(bytes); up.offset += bytes.length; this.touch(id, up);
        return { ...success, offset: up.offset };
      }
      if (raw.op !== 'finish') throw new VoiceError('invalid');
      up.processing = true; this.touch(id, up, 60_000);
      try {
        if (up.offset !== up.size) throw new VoiceError('invalid');
        const place = await this.src.lookup(session);
        if (place.agent !== up.agent || place.stamp !== up.stamp) throw new VoiceError('changed');
        if (up.controller.signal.aborted) throw new VoiceError('cancelled');
        const wav = Buffer.concat(up.chunks); up.chunks.length = 0; pcmFromWav(wav);
        const text = await this.src.transcribe(up.agent, wav, up.language, up.controller.signal);
        if (up.controller.signal.aborted) throw new VoiceError('cancelled');
        const current = await this.src.lookup(session);
        if (up.controller.signal.aborted) throw new VoiceError('cancelled');
        if (current.agent !== up.agent || current.stamp !== up.stamp) throw new VoiceError('changed');
        if (!text.trim()) throw new VoiceError('empty');
        if (Buffer.byteLength(text) > VOICE_TEXT_BYTES) throw new VoiceError('limit');
        return { ...success, text };
      } finally { this.remove(id); }
    } catch (error) {
      return { ok: false, reason: error instanceof VoiceError ? error.reason : 'unavailable' };
    } finally {
      if (pending && this.pending.get(owner) === pending) this.pending.delete(owner);
    }
  }
}

export function createVoiceService(socketName?: string): VoiceService {
  return new VoiceService({
    credentials: readVoiceCredential, transcribe: transcribeNative,
    lookup: async (session) => {
      try {
        const before = await capturePane(session, socketName);
        const live = await sessionLive(session, { socketName });
        if (!live.ok) throw new VoiceError(live.reason === 'session-ended' ? 'session-ended' : 'unsupported');
        const provider = voiceProviderFor(live.agent, live.model);
        if (!provider) throw new VoiceError('unsupported');
        const after = await capturePane(session, socketName);
        if (before.pane !== after.pane || before.process !== after.process) throw new VoiceError('changed');
        const stamp = createHash('sha256').update(`${before.pane}\0${before.process}\0${provider}\0${live.model ?? ''}`).digest('hex');
        return { agent: provider, stamp };
      } catch (error) {
        if (isSessionEndedError(error)) throw new VoiceError('session-ended');
        throw error;
      }
    },
  });
}

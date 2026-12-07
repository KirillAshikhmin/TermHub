import WebSocket from 'ws';
import { VOICE_MAX_BYTES, VOICE_TEXT_BYTES, type VoiceProvider, type VoiceLanguage } from '@termhub/protocol/voice';
import { readVoiceCredential, VoiceError, type VoiceCredential } from './voice-auth.js';

export function pcmFromWav(wav: Buffer): Buffer {
  if (wav.length < 46 || wav.length > VOICE_MAX_BYTES || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE' || wav.readUInt32LE(4) !== wav.length - 8) throw new VoiceError('invalid');
  let format = false;
  let pcm: Buffer | undefined;
  for (let at = 12; at + 8 <= wav.length;) {
    const size = wav.readUInt32LE(at + 4);
    const end = at + 8 + size;
    if (end > wav.length) throw new VoiceError('invalid');
    const kind = wav.toString('ascii', at, at + 4);
    if (kind === 'fmt ') {
      if (format || size < 16 || wav.readUInt16LE(at + 8) !== 1 || wav.readUInt16LE(at + 10) !== 1 || wav.readUInt32LE(at + 12) !== 16000 || wav.readUInt32LE(at + 16) !== 32000 || wav.readUInt16LE(at + 20) !== 2 || wav.readUInt16LE(at + 22) !== 16) throw new VoiceError('invalid');
      format = true;
    } else if (kind === 'data') {
      if (pcm || size < 2 || size % 2) throw new VoiceError('invalid');
      pcm = wav.subarray(at + 8, end);
    }
    at = end + (size % 2);
  }
  if (!format || !pcm) throw new VoiceError('invalid');
  return pcm;
}

function statusError(status: number): VoiceError {
  return new VoiceError(status === 401 ? 'login-expired' : status === 403 ? 'restricted' : status === 429 ? 'rate-limit' : 'unavailable');
}
function transcript(value: unknown): string {
  if (typeof value !== 'string' || Buffer.byteLength(value) > VOICE_TEXT_BYTES) throw new VoiceError('unavailable');
  const text = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  if (!text) throw new VoiceError('empty');
  return text;
}
interface ProviderDeps {
  credential(agent: VoiceProvider): Promise<VoiceCredential>;
  fetch: typeof fetch;
  socket(url: string, opts: WebSocket.ClientOptions): WebSocket;
}

/** Эти интерфейсы принадлежат CLI/приложениям. Отказ не вызывает другой сервис. */
export async function transcribeNative(agent: VoiceProvider, wav: Buffer, language: VoiceLanguage, signal: AbortSignal, overrides: Partial<ProviderDeps> = {}): Promise<string> {
  const deps: ProviderDeps = { credential: readVoiceCredential, fetch, socket: (url, opts) => new WebSocket(url, opts), ...overrides };
  const pcm = pcmFromWav(wav);
  const timeout = AbortSignal.timeout(45_000);
  const cancel = AbortSignal.any([signal, timeout]);
  try {
    cancel.throwIfAborted();
    const credential = await deps.credential(agent);
    cancel.throwIfAborted();
    if (agent === 'claude') return await claude(pcm, language, credential, cancel, deps.socket);
    if (agent === 'gigachat') return await gigachat(wav, language, credential, cancel, deps.fetch);
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'dictation.wav');
    const headers = new Headers({ Authorization: `Bearer ${credential.token}` });
    if (agent === 'codex') {
      body.append('language', language);
      headers.set('originator', 'TermHub');
      if (credential.account) headers.set('ChatGPT-Account-Id', credential.account);
    }
    const url = agent === 'deepseek' ? 'https://api.deepseek.com/v1/tools/asr' : 'https://chatgpt.com/backend-api/transcribe';
    const res = await deps.fetch(url, {
      method: 'POST', redirect: 'error', body, signal: cancel,
      headers,
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (agent === 'deepseek' && res.status === 401) throw new VoiceError('deepseek-key');
      if (agent === 'deepseek' && res.status === 402) throw new VoiceError('balance');
      throw statusError(res.status);
    }
    const reader = res.body?.getReader();
    if (!reader) throw new VoiceError('unavailable');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break;
        size += next.value.byteLength;
        if (size > 128 * 1024) throw new VoiceError('unavailable');
        chunks.push(next.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return transcript(JSON.parse(Buffer.concat(chunks).toString('utf8')).text);
  } catch (error) {
    if (signal.aborted) throw new VoiceError('cancelled');
    if (timeout.aborted) throw new VoiceError('unavailable');
    if (error instanceof VoiceError) throw error;
    throw new VoiceError('unavailable');
  }
}

/** Официальный путь диктовки GigaChat: ключ авторизации → access token → аудио в
 *  хранилище → ответ модели с расшифровкой. Токен живёт 30 минут и кэшируется до
 *  истечения; отдельного STT-эндпоинта у GigaChat API нет. */
function gigachat(wav: Buffer, language: VoiceLanguage, credential: VoiceCredential, signal: AbortSignal, fetch: ProviderDeps['fetch']): Promise<string> {
  return gigachatRun(wav, language, credential, signal, fetch);
}

const GIGACHAT_OAUTH = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const GIGACHAT_API = 'https://api.giga.chat/v1';

/** Кэш access-токенов по ключу авторизации: `{ token, expiresAt }` до истечения. */
const gigachatTokens = new Map<string, { token: string; expiresAt: number }>();

async function gigachatRun(wav: Buffer, language: VoiceLanguage, credential: VoiceCredential, signal: AbortSignal, fetch: ProviderDeps['fetch']): Promise<string> {
  const access = await gigachatAccess(credential.token, signal, fetch);
  const fileId = await gigachatUpload(access, wav, signal, fetch);
  const prompt = language === 'ru'
    ? 'Расшифруй аудиозапись дословно. Отвечай только текстом распознанной речи, без пояснений и оформления.'
    : 'Transcribe the audio verbatim. Answer with the recognized text only, without explanations or formatting.';
  const res = await fetch(`${GIGACHAT_API}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: new Headers({ Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', 'User-Agent': 'TermHub/0.1.0' }),
    body: JSON.stringify({
      model: 'GigaChat-2-Pro',
      messages: [{ role: 'user', content: prompt, attachments: [fileId] }],
      max_tokens: 2048,
    }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw statusError(res.status);
  }
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new VoiceError('unavailable');
  return transcript(content);
}

async function gigachatAccess(key: string, signal: AbortSignal, fetch: ProviderDeps['fetch']): Promise<string> {
  const known = gigachatTokens.get(key);
  if (known && known.expiresAt > Date.now() + 30_000) return known.token;
  const res = await fetch(GIGACHAT_OAUTH, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: new Headers({
      Authorization: `Basic ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      RqUID: crypto.randomUUID(),
    }),
    body: new URLSearchParams({ scope: 'GIGACHAT_API_PERS' }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401) throw new VoiceError('gigachat-key');
    throw statusError(res.status);
  }
  const json = (await res.json()) as { access_token?: unknown; expires_at?: unknown };
  const token = json.access_token;
  const expiresAt = Number(json.expires_at);
  if (typeof token !== 'string' || !token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new VoiceError('gigachat-key');
  }
  gigachatTokens.set(key, { token, expiresAt });
  return token;
}

async function gigachatUpload(access: string, wav: Buffer, signal: AbortSignal, fetch: ProviderDeps['fetch']): Promise<string> {
  const body = new FormData();
  body.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'dictation.wav');
  body.append('purpose', 'general');
  const res = await fetch(`${GIGACHAT_API}/files`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: new Headers({ Authorization: `Bearer ${access}` }),
    body,
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401) throw new VoiceError('gigachat-key');
    throw statusError(res.status);
  }
  const json = (await res.json()) as { id?: unknown };
  if (typeof json.id !== 'string' || !json.id) throw new VoiceError('unavailable');
  return json.id;
}

function claude(pcm: Buffer, language: VoiceLanguage, credential: VoiceCredential, signal: AbortSignal, socket: ProviderDeps['socket']): Promise<string> {
  const params = new URLSearchParams({ encoding: 'linear16', sample_rate: '16000', channels: '1', endpointing_ms: '300', utterance_end_ms: '1000', language, use_conversation_engine: 'true', stt_provider: 'deepgram-nova3' });
  return new Promise((resolve, reject) => {
    const ws = socket(`wss://api.anthropic.com/api/ws/speech_to_text/voice_stream?${params}`, {
      headers: { Authorization: `Bearer ${credential.token}`, 'User-Agent': 'TermHub/0.1.0', 'x-app': 'cli' },
      handshakeTimeout: 10_000, maxPayload: 128 * 1024, followRedirects: false,
    });
    let settled = false; let interim = ''; let sent = false;
    const segments: string[] = [];
    const finish = (error?: VoiceError): void => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort);
      ws.terminate();
      if (error) reject(error);
      else { try { resolve(transcript([...segments, interim].filter(Boolean).join(' '))); } catch (err) { reject(err); } }
    };
    const abort = (): void => finish(new VoiceError('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    ws.on('error', () => finish(new VoiceError('unavailable')));
    ws.on('unexpected-response', (req, res) => { const error = statusError(res.statusCode ?? 500); res.resume(); finish(error); req.destroy(); });
    ws.on('open', () => {
      if (settled) return;
      ws.send(JSON.stringify({ type: 'KeepAlive' }));
      for (let at = 0; at < pcm.length; at += 16_384) ws.send(pcm.subarray(at, at + 16_384));
      sent = true;
      ws.send(JSON.stringify({ type: 'CloseStream' }));
    });
    ws.on('message', (raw) => {
      if (settled) return;
      try {
        const event = JSON.parse(raw.toString());
        if (event.type === 'TranscriptError' || event.type === 'error') { finish(new VoiceError('unavailable')); return; }
        if (event.type === 'TranscriptText' && typeof event.data === 'string') interim = event.data;
        if (event.type === 'TranscriptEndpoint') { if (interim) segments.push(interim); interim = ''; }
        if (Buffer.byteLength([...segments, interim].join(' ')) > VOICE_TEXT_BYTES) { finish(new VoiceError('limit')); return; }
        // Endpoint завершает отдельную фразу. После отправки готовой записи
        // следующие фразы могут прийти с задержкой: ждём закрытия всего потока.
      } catch { finish(new VoiceError('unavailable')); }
    });
    ws.on('close', (code) => finish(sent && (code === 1000 || code === 1005) ? undefined : new VoiceError('unavailable')));
  });
}

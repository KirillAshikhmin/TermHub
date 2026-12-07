import { describe, expect, it, vi } from 'vitest';
import { transcribeNative, pcmFromWav } from '../src/voice-providers.js';
import { credentialsFromJson, readVoiceCredential } from '../src/voice-auth.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function wav() {
  const b = Buffer.alloc(364);
  b.write('RIFF'); b.writeUInt32LE(356, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(320, 40);
  return b;
}
describe('native provider boundaries', () => {
  it('only reads the private key file paired with the official DeepSeek base in user settings', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deepseek-auth-'));
    try {
      vi.stubEnv('HOME', dir); vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
      vi.stubEnv('DEEPSEEK_API_KEY', ''); vi.stubEnv('ANTHROPIC_BASE_URL', '');
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'unrelated-oauth');
      const file = path.join(dir, 'key');
      await fs.writeFile(file, 'sk-example\n', { mode: 0o600 });
      const configure = (base: string, helper: string) => fs.writeFile(path.join(dir, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: base }, apiKeyHelper: helper }));
      const base = 'https://api.deepseek.com/anthropic';
      await configure(base, '/bin/cat ' + file);
      expect(await readVoiceCredential('deepseek')).toEqual({ token: 'sk-example' });
      await configure('https://api.deepseek.com.example/anthropic', '/bin/cat ' + file);
      await expect(readVoiceCredential('deepseek')).rejects.toMatchObject({ reason: 'deepseek-endpoint' });
      await configure(base, 'echo sk-example');
      await expect(readVoiceCredential('deepseek')).rejects.toMatchObject({ reason: 'deepseek-key' });
    } finally { vi.unstubAllEnvs(); await fs.rm(dir, { recursive: true, force: true }); }
  });
  it('uses the official DeepSeek ASR endpoint for a DeepSeek model', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ text: 'Привет' }));
    const socket = vi.fn();
    const credential = vi.fn(async () => ({ token: 'sk-test' }));
    expect(await transcribeNative('deepseek', wav(), 'ru', new AbortController().signal, { fetch: fetcher, socket, credential })).toBe('Привет');
    expect(credential).toHaveBeenCalledWith('deepseek');
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://api.deepseek.com/v1/tools/asr');
    expect(options?.redirect).toBe('error');
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer sk-test');
    const body = options?.body as FormData;
    expect(body.has('language')).toBe(false);
    expect(await (body.get('file') as Blob).arrayBuffer()).toEqual(new Uint8Array(wav()).buffer);
    expect(socket).not.toHaveBeenCalled();
  });
  it('sends Codex audio only to its native transcription endpoint', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ text: 'Привет' })));
    const credential = vi.fn(async () => ({ token: 'test-secret', account: 'test-account' }));
    const socket = vi.fn();
    const text = await transcribeNative('codex', wav(), 'ru', new AbortController().signal, { fetch: fetcher, credential, socket });
    expect(text).toBe('Привет'); expect(socket).not.toHaveBeenCalled();
    expect(credential).toHaveBeenCalledWith('codex');
    const [url, opts] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/transcribe');
    expect(opts.redirect).toBe('error');
    expect(new Headers(opts.headers).get('Authorization')).toBe('Bearer test-secret');
    expect((opts.body as FormData).get('language')).toBe('ru');
  });
  it.each([[401, 'login-expired'], [403, 'restricted'], [429, 'rate-limit'], [500, 'unavailable']])('sanitizes HTTP %s and never falls back', async (status, reason) => {
    const fetcher = vi.fn(async () => new Response('secret should not escape', { status: Number(status) }));
    const socket = vi.fn();
    await expect(transcribeNative('codex', wav(), 'en', new AbortController().signal, { fetch: fetcher, socket, credential: async () => ({ token: 'secret' }) })).rejects.toMatchObject({ reason });
    expect(fetcher).toHaveBeenCalledOnce(); expect(socket).not.toHaveBeenCalled();
  });
  it('accepts only mono 16 kHz PCM16 WAV with a complete body', () => {
    expect(pcmFromWav(wav()).length).toBe(320);
    const stereo = wav(); stereo.writeUInt16LE(2, 22);
    expect(() => pcmFromWav(stereo)).toThrow();
    expect(() => pcmFromWav(wav().subarray(0, 100))).toThrow();
  });
  it('GigaChat: ключ → access token → аудио в хранилище → расшифровка модели', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, options) => {
      const url = String(input);
      if (url.includes('/api/v2/oauth')) return Response.json({ access_token: 'gc-token', expires_at: Date.now() + 1_800_000 });
      if (url.endsWith('/files')) {
        const body = options?.body as FormData;
        expect(body.get('purpose')).toBe('general');
        expect(body.has('file')).toBe(true);
        return Response.json({ id: 'file-1' });
      }
      if (url.endsWith('/chat/completions')) {
        const body = JSON.parse(String(options?.body)) as { model?: string; messages?: Array<{ content?: unknown; attachments?: string[] }> };
        expect(body.model).toBe('GigaChat-2-Pro');
        expect(body.messages?.[0]?.attachments).toEqual(['file-1']);
        return Response.json({ choices: [{ message: { content: 'Привет' } }] });
      }
      throw new Error(`unexpected ${url}`);
    });
    const credential = vi.fn(async () => ({ token: 'basic-key' }));
    const text = await transcribeNative('gigachat', wav(), 'ru', new AbortController().signal, { fetch: fetcher, socket: vi.fn(), credential });
    expect(text).toBe('Привет');
    expect(credential).toHaveBeenCalledWith('gigachat');
    const [oauthUrl, oauthOpts] = fetcher.mock.calls[0]!;
    expect(oauthUrl).toBe('https://ngw.devices.sberbank.ru:9443/api/v2/oauth');
    expect(new Headers(oauthOpts?.headers).get('authorization')).toBe('Basic basic-key');
    expect(String((oauthOpts?.body as URLSearchParams).get('scope'))).toBe('GIGACHAT_API_PERS');
    const [filesUrl, filesOpts] = fetcher.mock.calls[1]!;
    expect(filesUrl).toBe('https://api.giga.chat/v1/files');
    expect(new Headers(filesOpts?.headers).get('authorization')).toBe('Bearer gc-token');
  });
  it('GigaChat без ключа — отказ причиной ключа', async () => {
    vi.stubEnv('GIGACHAT_AUTHORIZATION_KEY', '');
    vi.stubEnv('GIGACHAT_CLIENT_ID', '');
    vi.stubEnv('GIGACHAT_CLIENT_SECRET', '');
    try {
      await expect(readVoiceCredential('gigachat')).rejects.toMatchObject({ reason: 'gigachat-key' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('does not use API keys or another provider’s credentials', () => {
    expect(() => credentialsFromJson('codex', { OPENAI_API_KEY: 'secret' })).toThrow();
    expect(() => credentialsFromJson('claude', { tokens: { access_token: 'codex-secret' } })).toThrow();
    expect(() => credentialsFromJson('claude', { claudeAiOauth: { accessToken: 'expired', expiresAt: 1 } })).toThrow();
    expect(credentialsFromJson('claude', { claudeAiOauth: { accessToken: 'claude-token', expiresAt: Date.now() + 60_000 } }).token).toBe('claude-token');
  });
});

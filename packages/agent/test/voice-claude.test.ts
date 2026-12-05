import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { transcribeNative } from '../src/voice-providers.js';

const servers: WebSocketServer[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { for (const client of server.clients) client.terminate(); await new Promise<void>((r) => server.close(() => r())); } });
function wav(): Buffer {
  const b = Buffer.alloc(3244); b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40); return b;
}
async function start() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address(); if (typeof address === 'string') throw new Error('address');
  return { server, url: `ws://127.0.0.1:${address.port}` };
}
it('keeps delayed Claude segments until the stream finishes, never calling Codex', async () => {
  const { server, url } = await start(); const received: Buffer[] = []; const fetcher = vi.fn();
  server.on('connection', (ws) => ws.on('message', (bytes, binary) => {
    if (binary) { received.push(Buffer.from(bytes as Buffer)); return; }
    if (JSON.parse(bytes.toString()).type !== 'CloseStream') return;
    ws.send(JSON.stringify({ type: 'TranscriptText', data: 'Первая фраза.' }));
    ws.send(JSON.stringify({ type: 'TranscriptEndpoint' }));
    setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'TranscriptText', data: 'Вторая фраза.' }));
      ws.send(JSON.stringify({ type: 'TranscriptEndpoint' })); ws.close(1000);
    }, 2150);
  }));
  const credential = vi.fn(async () => ({ token: 'synthetic-token' }));
  const socket = vi.fn((remote: string, opts: WebSocket.ClientOptions) => {
    expect(remote.startsWith('wss://api.anthropic.com/api/ws/speech_to_text/voice_stream?')).toBe(true);
    expect(new URL(remote).searchParams.get('language')).toBe('ru');
    return new WebSocket(url, opts);
  });
  const result = await transcribeNative('claude', wav(), 'ru', new AbortController().signal, { socket, credential, fetch: fetcher });
  expect(result).toBe('Первая фраза. Вторая фраза.'); expect(Buffer.concat(received)).toEqual(wav().subarray(44));
  expect(credential).toHaveBeenCalledWith('claude'); expect(fetcher).not.toHaveBeenCalled();
});
it('reports an abnormal stream close instead of accepting a partial transcript', async () => {
  const { server, url } = await start();
  server.on('connection', (ws) => { ws.send(JSON.stringify({ type: 'TranscriptText', data: 'unfinished' })); setTimeout(() => ws.terminate(), 50); });
  await expect(transcribeNative('claude', wav(), 'en', new AbortController().signal, { credential: async () => ({ token: 'test' }), socket: (_url, opts) => new WebSocket(url, opts) })).rejects.toMatchObject({ reason: 'unavailable' });
});

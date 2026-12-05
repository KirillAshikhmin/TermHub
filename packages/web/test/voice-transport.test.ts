// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { decodeFrame, frameJson, FrameType, jsonFrame } from '@termhub/protocol/frames';
import { installRelayHarness, streaming } from './relay-harness';
import { LanTransport } from '../src/transport';
installRelayHarness();
afterEach(() => vi.unstubAllGlobals());
it('LAN preserves the session and selected native provider', async () => {
  const fetcher = vi.fn(async () => ({ ok: true, text: async () => JSON.stringify({ ok: true, agent: 'claude', stamp: 'x' }) }));
  vi.stubGlobal('fetch', fetcher);
  const request = { session: 'chat', agent: 'claude', op: 'check' } as const;
  expect(await new LanTransport().voice(request)).toEqual({ ok: true, agent: 'claude', stamp: 'x' });
  const [url, opts] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('/api/voice'); expect(JSON.parse(String(opts.body))).toEqual(request);
});
it('relay encrypts voice requests and matches their response id', async () => {
  const { transport, ws, agentEnc, agentDec, firstEncrypted } = streaming();
  const pending = transport.voice({ session: 'chat', agent: 'codex', op: 'check' });
  const frame = decodeFrame(agentDec.pull(ws.sent[firstEncrypted] as Uint8Array));
  expect(frame.type).toBe(FrameType.Voice);
  const request = frameJson<{ id: number; agent: string }>(frame);
  expect(request.agent).toBe('codex');
  const response = { ok: false, reason: 'login-expired' };
  ws.deliverBinary(agentEnc.push(jsonFrame(FrameType.VoiceResult, 0, { id: request.id, ...response })));
  expect(await pending).toEqual(response);
});

import { describe, expect, it } from 'vitest';
import { encodeVoiceWav } from '../src/voice-audio';
describe('browser audio conversion', () => {
  it('converts 48 kHz mono to a bounded PCM16 WAV with correct duration and clipping', async () => {
    const samples = new Float32Array(48000); samples.fill(2, 0, 24000); samples.fill(-2, 24000);
    const blob = encodeVoiceWav([samples], 48000);
    const bytes = new Uint8Array(await blob.arrayBuffer()); const v = new DataView(bytes.buffer);
    expect(blob.type).toBe('audio/wav'); expect(bytes.length).toBe(32044);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('RIFF');
    expect(v.getUint16(22, true)).toBe(1); expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getInt16(44, true)).toBe(32767); expect(v.getInt16(bytes.length - 2, true)).toBe(-32768);
  });
  it('supports the 44.1 kHz microphone rate across input chunks', async () => {
    const a = new Float32Array(22050).fill(0.5);
    expect((await encodeVoiceWav([a, a], 44100).arrayBuffer()).byteLength).toBe(32044);
  });
  it('rejects empty audio and limits recordings to two minutes', () => {
    expect(() => encodeVoiceWav([], 48000)).toThrow();
    expect(() => encodeVoiceWav([new Float32Array(16000 * 121)], 16000)).toThrow();
  });
});

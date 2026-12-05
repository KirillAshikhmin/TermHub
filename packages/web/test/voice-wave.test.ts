// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { microphoneLevel, mountVoiceWave } from '../src/voice-wave';
afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });
it('measures real samples: silence stays flat and speech raises the bars', () => {
  expect(microphoneLevel(new Float32Array(100))).toBe(0);
  const quiet = microphoneLevel(new Float32Array(100).fill(.01));
  const loud = microphoneLevel(new Float32Array(100).fill(.3));
  expect(quiet).toBeGreaterThan(0); expect(loud).toBeGreaterThan(quiet); expect(loud).toBeLessThanOrEqual(1);
  expect(microphoneLevel(new Float32Array([NaN, Infinity]))).toBe(0);
});
it('moves recorded levels through time and stops animation when hidden', () => {
  let frame!: FrameRequestCallback;
  const raf = vi.fn((fn: FrameRequestCallback) => { frame = fn; return 7; });
  const cancel = vi.fn(); vi.stubGlobal('requestAnimationFrame', raf); vi.stubGlobal('cancelAnimationFrame', cancel);
  const wave = mountVoiceWave(); document.body.append(wave.el);
  expect(raf).not.toHaveBeenCalled();
  wave.active(true); wave.level(1); frame(0); frame(100); frame(200);
  expect([...wave.el.querySelectorAll('line')].some((bar) => Number(bar.getAttribute('y2')) - Number(bar.getAttribute('y1')) > 10)).toBe(true);
  wave.level(0); frame(500);
  expect(wave.el.querySelector('g')?.getAttribute('transform')).toContain('translate');
  wave.active(false); expect(cancel).toHaveBeenCalledWith(7); expect(wave.el.hidden).toBe(true);
  wave.teardown();
});

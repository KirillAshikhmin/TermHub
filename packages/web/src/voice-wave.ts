const SVG = 'http://www.w3.org/2000/svg';
const STEP_MS = 80;
const GAP = 5;

/** RMS без искусственного движения: тишина оставляет только линию точек. */
export function microphoneLevel(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) if (Number.isFinite(sample)) sum += sample * sample;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return Math.min(1, Math.sqrt(rms) * 2.8);
}

export function mountVoiceWave(): { el: HTMLDivElement; level(value: number): void; active(on: boolean): void; teardown(): void } {
  const el = document.createElement('div'); el.className = 'th-voice__wave'; el.hidden = true; el.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG, 'svg'); svg.setAttribute('preserveAspectRatio', 'none');
  const group = document.createElementNS(SVG, 'g'); svg.append(group); el.append(svg);
  let running = false, raf = 0, level = 0, previous = -1, lastLevelAt = 0;
  let history: number[] = [];
  let bars: SVGLineElement[] = [];
  const draw = (now: number): void => {
    if (!running) return;
    const width = Math.max(40, Math.min(2000, el.clientWidth || 300));
    const count = Math.ceil(width / GAP) + 2;
    if (bars.length !== count) {
      bars = Array.from({ length: count }, (_, index) => {
        const bar = document.createElementNS(SVG, 'line'); bar.setAttribute('x1', String(index * GAP)); bar.setAttribute('x2', String(index * GAP)); return bar;
      });
      group.replaceChildren(...bars); history = Array(count).fill(0); previous = now;
      svg.setAttribute('viewBox', `0 0 ${width} 40`);
    }
    if (previous < 0) previous = now;
    const steps = Math.min(count, Math.floor((now - previous) / STEP_MS));
    for (let i = 0; i < steps; i++) { history.shift(); history.push(now - lastLevelAt < 300 ? level : 0); }
    previous += steps * STEP_MS;
    group.setAttribute('transform', `translate(${-Math.min(1, (now - previous) / STEP_MS) * GAP},0)`);
    bars.forEach((bar, index) => {
      const height = 2 + (history[index] ?? 0) * 32;
      bar.setAttribute('y1', String((40 - height) / 2)); bar.setAttribute('y2', String((40 + height) / 2));
    });
    raf = requestAnimationFrame(draw);
  };
  const active = (on: boolean): void => {
    if (running === on) return;
    running = on; el.hidden = !on;
    if (on) { previous = -1; history.fill(0); level = 0; raf = requestAnimationFrame(draw); }
    else { cancelAnimationFrame(raf); }
  };
  return { el, level: (value) => { level = Math.max(0, Math.min(1, value)); lastLevelAt = performance.now(); }, active, teardown: () => { active(false); el.remove(); } };
}

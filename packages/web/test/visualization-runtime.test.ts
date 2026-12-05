import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Window, type HTMLElement, type HTMLInputElement, type HTMLSelectElement, type HTMLButtonElement } from 'happy-dom';

const runtime = readFileSync(new URL('../public/visualization-runtime.js', import.meta.url), 'utf8');
const windows: Window[] = [];
function boot(html = '', config: Record<string, unknown> = {}) {
  const window = new Window({ url: 'https://termhub.test/visualization.html' });
  windows.push(window);
  const sent: Record<string, any>[] = [];
  const parent = { postMessage: (value: Record<string, any>) => sent.push(value) };
  Object.defineProperty(window, 'parent', { value: parent });
  window.requestAnimationFrame = (() => 0) as unknown as typeof window.requestAnimationFrame;
  Object.assign(window, { __termhubVisualizationConfig: {
    parentOrigin: 'https://termhub.test', generation: 7, theme: 'dark', state: null, language: 'en', ...config,
  } });
  window.document.body.innerHTML = html;
  window.eval(runtime);
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  const hostMessage = (data: Record<string, unknown>, source: unknown = parent, origin = 'https://termhub.test') => {
    window.dispatchEvent(new window.MessageEvent('message', { data, source: source as never, origin }));
  };
  const reply = (id: string, rest: Record<string, unknown> = {}) => hostMessage({
    type: 'termhub:visualization:result', id, generation: 7, ok: true, ...rest,
  });
  return { window, document: window.document, api: (window as any).openai, Tweak: (window as any).Tweak, sent, hostMessage, reply };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(async () => { for (const window of windows.splice(0)) await window.happyDOM.close(); vi.restoreAllMocks(); });

describe('isolated visualization helpers', () => {
  it('binds slider, color, toggle and select before repaint, and resets the original values', () => {
    const { document, window, Tweak } = boot('<article id="player" aria-label="Player"></article>');
    expect(Tweak).toBeTypeOf('function');
    const state = { radius: 18, accent: '#7c3aed', playing: true, density: 'Compact' };
    const renders: typeof state[] = [];
    const tweak = new Tweak({ container: document.getElementById('player'), onChange: () => renders.push({ ...state }) });
    expect(tweak.addSlider(state, 'radius', { min: 0, max: 40, label: 'Radius', unit: 'px' })).toBe(tweak);
    tweak.addColorPicker(state, 'accent', { label: 'Accent' }).addToggle(state, 'playing', { label: 'Playing' })
      .addSelect(state, 'density', { options: ['Compact', { label: 'Comfortable', value: 'Comfortable' }] });
    const range = document.querySelector<HTMLInputElement>('input[type="range"]')!;
    range.value = '25'; range.dispatchEvent(new window.Event('input', { bubbles: true }));
    const color = document.querySelector<HTMLInputElement>('input[type="color"]')!;
    color.value = '#2255aa'; color.dispatchEvent(new window.Event('input', { bubbles: true }));
    const toggle = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    toggle.checked = false; toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    const select = document.querySelector<HTMLSelectElement>('select')!;
    select.value = 'Comfortable'; select.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(state).toEqual({ radius: 25, accent: '#2255aa', playing: false, density: 'Comfortable' });
    expect(renders.at(-1)).toEqual(state);
    document.querySelector<HTMLButtonElement>('[data-tweak-reset]')!.click();
    expect(state).toEqual({ radius: 18, accent: '#7c3aed', playing: true, density: 'Compact' });
    expect(renders.at(-1)).toEqual(state);
    tweak.dispose();
    expect(document.querySelector('input[type="range"]')).toBeNull();
  });

  it('retains edits across carousel variants and shows only their connected control groups', async () => {
    const { document, window, Tweak } = boot(`<div class="viz-carousel" aria-label="Designs">
      <section data-variant="Compact"><div id="a" aria-label="Compact controls"></div></section>
      <section data-variant="Editorial"><div id="b" aria-label="Editorial controls"></div></section></div>`);
    expect(Tweak).toBeTypeOf('function');
    const a = { size: 12 }, b = { size: 20 };
    new Tweak({ container: document.getElementById('a') }).addSlider(a, 'size', { min: 0, max: 50 });
    new Tweak({ container: document.getElementById('b') }).addSlider(b, 'size', { min: 0, max: 50 });
    const groups = () => [...document.querySelectorAll<HTMLElement>('[data-tweak-group]')];
    expect(groups().map((g) => g.hidden)).toEqual([false, true]);
    const range = groups()[0].querySelector<HTMLInputElement>('input')!;
    range.value = '16'; range.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-carousel-next]')!.click();
    await settle();
    expect(document.querySelector('.viz-carousel')!.getAttribute('data-active-variant')).toBe('Editorial');
    expect(groups().map((g) => g.hidden)).toEqual([true, false]);
    document.querySelector<HTMLButtonElement>('[data-carousel-next]')!.click();
    await settle();
    expect(a.size).toBe(16);
    expect(groups().map((g) => g.hidden)).toEqual([false, true]);
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[data-carousel-choice]')];
    choices[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(choices[1]);
    choices[1].click();
    expect(choices[1].getAttribute('aria-current')).toBe('true');
  });

  it('limits Tweak controls/options and leaves invalid bindings inert', () => {
    const { document, Tweak } = boot('<div id="target"></div>');
    expect(Tweak).toBeTypeOf('function');
    const state: Record<string, unknown> = { bad: 'missing', finite: NaN, color: 'url(evil)' };
    const tweak = new Tweak({ container: document.getElementById('target') });
    tweak.addSelect(state, 'bad', { options: Array.from({ length: 13 }, (_, n) => String(n)) });
    tweak.addSlider(state, 'finite', { min: 0, max: 100 });
    tweak.addColorPicker(state, 'color');
    expect(document.querySelectorAll('[data-tweak-control]')).toHaveLength(0);
    for (let n = 0; n < 20; n++) { state[n] = n; tweak.addSlider(state, String(n), { min: 0, max: 100 }); }
    expect(document.querySelectorAll('[data-tweak-control]')).toHaveLength(12);
  });

  it('selects tabs with arrows/Home/End, skips disabled tabs and labels shared panels', () => {
    const { document, window } = boot(`<div class="nav nav-pills" role="tablist">
      <button id="mac" role="tab" aria-controls="shared" aria-selected="true">Mac</button>
      <button id="bad" role="tab" aria-controls="bad-panel" disabled>Disabled</button>
      <button id="linux" role="tab" aria-controls="shared">Linux</button>
      <button id="win" role="tab" aria-controls="win-panel">Windows</button></div>
      <div id="shared" role="tabpanel"></div><div id="bad-panel" role="tabpanel"></div><div id="win-panel" role="tabpanel"></div>`);
    const mac = document.getElementById('mac')!, linux = document.getElementById('linux')!, win = document.getElementById('win')!;
    mac.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(linux.getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById('shared')!.getAttribute('aria-labelledby')).toBe('linux');
    expect(document.getElementById('shared')!.hasAttribute('hidden')).toBe(false);
    linux.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(win.getAttribute('aria-selected')).toBe('true');
    expect(document.getElementById('shared')!.hasAttribute('hidden')).toBe(true);
    win.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(mac);
    expect(mac.getAttribute('aria-selected')).toBe('true');
  });

  it('keeps tooltip content plain text and restores existing accessibility descriptions', async () => {
    const { document, window } = boot('<button aria-describedby="help" data-tooltip="&lt;img src=x&gt; Details">More</button><p id="help">Help</p>');
    const button = document.querySelector('button')!;
    button.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('<img src=x> Details');
    expect(document.querySelector('[role="tooltip"] img')).toBeNull();
    expect(button.getAttribute('aria-describedby')).toMatch(/^help /);
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[role="tooltip"]')?.hasAttribute('hidden')).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe('help');
    button.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    button.remove(); await settle();
    expect(document.querySelector('[role="tooltip"]')?.hasAttribute('hidden')).toBe(true);
  });

  it('cleans up tooltips when a trigger is removed inside an open shadow root', async () => {
    const { document, window } = boot('<div id="shadow"></div>');
    const shadow = document.getElementById('shadow')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button data-tooltip="Shadow details">Details</button>';
    await settle();
    const button = shadow.querySelector('button')!;
    button.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true, composed: true }));
    const tooltip = shadow.querySelector('[role="tooltip"]') || document.querySelector('[role="tooltip"]');
    expect(tooltip?.hasAttribute('hidden')).toBe(false);
    expect(shadow.getElementById(button.getAttribute('aria-describedby')!)).toBe(tooltip);
    button.remove(); await settle();
    expect(tooltip?.hasAttribute('hidden')).toBe(true);
  });

  it('loads the allowed icon helper even when icons are created after initialization', () => {
    const { document } = boot('<main>Icons appear after an interaction</main>');
    expect([...document.scripts].some((script) => script.src === 'https://unpkg.com/lucide@1.17.0/dist/umd/lucide.js')).toBe(true);
  });

  it('publishes optimistic normalized state and waits for a parent persistence receipt', async () => {
    const { window, api, sent, reply, hostMessage } = boot();
    expect(api?.setWidgetState).toBeTypeOf('function');
    const changes: any[] = [];
    window.addEventListener('openai:set_globals', (event: any) => changes.push(event.detail.globals));
    let persisted = false;
    const saved = api.setWidgetState({ modelContent: { category: 'A' } }).then(() => { persisted = true; });
    expect(api.widgetState).toEqual({ modelContent: { category: 'A' }, privateContent: null });
    expect(changes[0].widgetState).toEqual(api.widgetState);
    expect(persisted).toBe(false);
    const request = sent.find((x) => x.type === 'termhub:visualization:state')!;
    expect(request).toMatchObject({ generation: 7, state: api.widgetState });
    hostMessage({ type: 'termhub:visualization:result', id: request.id, generation: 6, ok: true });
    await settle(); expect(persisted).toBe(false);
    reply(request.id); await saved; expect(persisted).toBe(true);
    hostMessage({ type: 'termhub:visualization:state', generation: 7, state: { privateContent: { expanded: true } } });
    expect(api.widgetState).toEqual({ modelContent: null, privateContent: { expanded: true } });
    expect(sent.filter((x) => x.type === 'termhub:visualization:state')).toHaveLength(1);
  });

  it('rejects invalid JSON and oversized UTF-8 state without posting it', async () => {
    const { api, sent } = boot();
    expect(api?.setWidgetState).toBeTypeOf('function');
    const cyclic: any = {}; cyclic.self = cyclic;
    for (const value of [[], null, { a: undefined }, { a: () => 1 }, { a: NaN }, cyclic,
      { imageIds: ['x'] }, { modelContent: 'я'.repeat(9000) }]) {
      await expect(api.setWidgetState(value)).rejects.toMatchObject({ message: expect.any(String), code: expect.any(String) });
    }
    expect(sent.filter((x) => x.type === 'termhub:visualization:state')).toHaveLength(0);
  });

  it('settles follow-ups only on the matching trusted host response and rejects floods', async () => {
    const { api, sent, hostMessage, reply } = boot();
    expect(api?.sendFollowUpMessage).toBeTypeOf('function');
    let accepted = false;
    const request = api.sendFollowUpMessage({ prompt: 'Explain the selected range', title: 'Investigate' }).then(() => { accepted = true; });
    const outgoing = sent.find((x) => x.type === 'termhub:visualization:followup')!;
    expect(outgoing).toMatchObject({ generation: 7, prompt: 'Explain the selected range', title: 'Investigate' });
    await expect(api.sendFollowUpMessage({ prompt: 'Replace it' })).rejects.toMatchObject({ code: 'busy' });
    hostMessage({ type: 'termhub:visualization:result', id: outgoing.id, generation: 7, ok: true }, {});
    hostMessage({ type: 'termhub:visualization:result', id: outgoing.id, generation: 7, ok: true }, undefined, 'https://evil.test');
    await settle(); expect(accepted).toBe(false);
    reply(outgoing.id); await request; expect(accepted).toBe(true);
    const denied = api.sendFollowUpMessage({ prompt: 'Second request' });
    reply(sent.at(-1)!.id, { ok: false, error: { code: 'cancelled', message: 'Cancelled by user' } });
    await expect(denied).rejects.toMatchObject({ code: 'cancelled', message: 'Cancelled by user' });
    await expect(api.sendFollowUpMessage({ prompt: ' ' })).rejects.toMatchObject({ code: 'invalid_prompt' });
  });

  it('emits theme globals and reports initial height without relying on animation frames', () => {
    const { api, document, window, sent, hostMessage } = boot('<main>Chart</main>', { theme: 'light' });
    expect(api?.theme).toBe('light');
    const globals: any[] = [];
    window.addEventListener('openai:set_globals', (event: any) => globals.push(event.detail.globals));
    hostMessage({ type: 'termhub:visualization:theme', generation: 7, theme: 'dark' });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(api.visualizationTheme).toBe('dark');
    expect(globals.at(-1).theme).toBe('dark');
    expect(sent.some((x) => x.type === 'termhub:visualization:size' && x.generation === 7 && Number.isFinite(x.height))).toBe(true);
  });
});

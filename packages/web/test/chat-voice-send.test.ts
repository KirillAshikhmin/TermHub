// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAction, LiveState } from '@termhub/protocol/chat';
import type { VoiceAgent, VoiceRequest, VoiceResult } from '@termhub/protocol/voice';
import { mountComposer, type ComposerHandle } from '../src/chat-composer';
import type { LiveHandle } from '../src/chat-live';
import type { Transport } from '../src/transport';
import { recordVoice } from '../src/voice-audio';

vi.mock('../src/capabilities', () => ({ whenCap: async () => true }));
vi.mock('../src/voice-audio', () => ({ recordVoice: vi.fn() }));
const handles: ComposerHandle[] = [];
beforeEach(() => { localStorage.clear(); vi.mocked(recordVoice).mockReset(); });
afterEach(() => { handles.splice(0).forEach((h) => h.teardown()); document.body.replaceChildren(); });
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture(agent: VoiceAgent = 'codex') {
  let model = agent === 'claude' ? 'Sonnet' : 'gpt';
  const host = document.createElement('div'); document.body.append(host);
  const actions: ChatAction[] = [], messages: string[] = [];
  const stop = vi.fn(async () => new Blob([new Uint8Array(4000)], { type: 'audio/wav' }));
  const cancel = vi.fn(); vi.mocked(recordVoice).mockResolvedValue({ stop, cancel });
  let recognize: ((result: VoiceResult) => void) | undefined;
  const voice = vi.fn(async (request: VoiceRequest): Promise<VoiceResult> => {
    if (request.op === 'check') return { ok: true, agent: request.agent, stamp: 'stamp' };
    if (request.op === 'start') return { ok: true, agent: request.agent, upload: 'upload' };
    if (request.op === 'finish') return new Promise((r) => { recognize = r; });
    return { ok: true, agent: request.agent, offset: request.op === 'append' ? request.offset + atob(request.data).length : 0 };
  });
  const live = {
    state: (): LiveState => ({ ok: true, agent, model, tested: true, screen: { kind: 'idle' }, modes: [], models: [] }),
    act: async (action: ChatAction) => { actions.push(action); return { ok: true, screen: { kind: 'idle' } }; },
    subscribe: () => () => {}, refresh: async () => {},
  } as unknown as LiveHandle;
  const composer = mountComposer(host, 'voice-chat', {
    transport: { mode: 'lan', voice, commands: async () => ({ ok: true, commands: [], verified: true }) } as unknown as Transport,
    live,
    thread: { entries: () => [], transcript: () => 'thread', awaitingResumeTranscript: () => false, refresh() {},
      addLocal: (text) => { messages.push(text); return { set() {}, remove() {} }; } },
  });
  handles.push(composer);
  const send = host.querySelector<HTMLButtonElement>('.th-composer__send')!;
  const mic = host.querySelector<HTMLButtonElement>('.th-composer__mic')!;
  const field = host.querySelector<HTMLTextAreaElement>('textarea')!;
  return { composer, host, send, mic, field, actions, messages, stop, cancel, voice,
    setModel: (name: string) => { model = name; composer.setText(field.value); },
    start: async () => { await flush(); mic.click(); await flush(); },
    pending: async () => { await vi.waitFor(() => expect(recognize).toBeTypeOf('function')); },
    resolve: async (result: VoiceResult = { ok: true, agent, text: 'Распознанное сообщение' }) => { recognize!(result); recognize = undefined; await flush(); },
  };
}

describe('send while recording', () => {
  it('switches dictation services with the model in the same Claude Code chat', async () => {
    const f = fixture('claude');
    for (const [model, provider] of [['deepseek-flash[1m]', 'deepseek'], ['Opus 5.5', 'claude']] as const) {
      f.voice.mockClear(); f.setModel(model); await f.start();
      expect(f.mic.closest('.th-composer')!.querySelector('.th-voice__status')!.textContent).toContain(provider === 'deepseek' ? 'DeepSeek' : 'Claude');
      f.mic.click(); await f.pending(); await f.resolve({ ok: true, agent: provider, text: model });
      expect(f.voice.mock.calls.map(([r]) => r.agent)).toEqual([provider, provider, provider, provider]);
    }
  });
  it.each(['mic', 'send', 'field'] as const)('Enter on %s finishes and sends instead of activating its focused control', async (target) => {
    const f = fixture(); await f.start();
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    f[target].dispatchEvent(key); expect(key.defaultPrevented).toBe(true);
    await f.pending(); await f.resolve();
    expect(f.actions).toEqual([{ kind: 'prompt', text: 'Распознанное сообщение', key: expect.any(String) }]);
    const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    f[target].dispatchEvent(repeat); expect(repeat.defaultPrevented).toBe(true);
    const release = new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true });
    window.dispatchEvent(release); expect(release.defaultPrevented).toBe(true);
    expect(f.stop).toHaveBeenCalledOnce(); expect(f.actions).toHaveLength(1);
  });
  it.each(['mic', 'send', 'field'] as const)('Space on %s stops into a draft without sending or a second native click', async (target) => {
    const f = fixture(); await f.start();
    const key = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    f[target].dispatchEvent(key); expect(key.defaultPrevented).toBe(true);
    await f.pending(); await f.resolve();
    const release = new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    window.dispatchEvent(release); expect(release.defaultPrevented).toBe(true);
    expect(f.actions).toEqual([]); expect(f.field.value).toBe('Распознанное сообщение');
    expect(f.stop).toHaveBeenCalledOnce();
  });
  it('leaves other controls, modified keys and IME composition alone', async () => {
    const f = fixture(); await f.start();
    const outside = document.createElement('textarea'); document.body.append(outside);
    for (const [target, init] of [
      [outside, { key: 'Enter' }],
      [f.host.querySelector('.th-voice__cancel')!, { key: 'Enter' }],
      [f.mic, { key: 'Enter', isComposing: true }],
      [f.mic, { key: 'Enter', shiftKey: true }],
      [f.mic, { key: ' ', ctrlKey: true }],
    ] as const) {
      const key = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      target.dispatchEvent(key); expect(key.defaultPrevented).toBe(false);
    }
    expect(f.stop).not.toHaveBeenCalled(); expect(f.actions).toEqual([]);
  });
  it.each(['keyup', 'blur'])('keeps ordinary typing after %s', async (reset) => {
    const f = fixture(); await f.start();
    f.mic.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    await f.pending(); await f.resolve();
    window.dispatchEvent(reset === 'blur' ? new Event('blur') : new KeyboardEvent('keyup', { key: ' ', cancelable: true }));
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    f.field.dispatchEvent(space); expect(space.defaultPrevented).toBe(false);
    expect(f.field.value).toBe('Распознанное сообщение'); expect(f.actions).toEqual([]);
  });
  it('removes the held-key listener when the chat is closed', async () => {
    const f = fixture(); await f.start();
    const key = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    f.mic.dispatchEvent(key); expect(key.defaultPrevented).toBe(true);
    await f.pending(); f.composer.teardown();
    const release = new KeyboardEvent('keyup', { key: 'Enter', cancelable: true });
    window.dispatchEvent(release); expect(release.defaultPrevented).toBe(false);
    await f.resolve(); expect(f.actions).toEqual([]);
  });
  it.each(['codex', 'claude'] as const)('%s sends the recognized recording once, including an empty starting draft', async (agent) => {
    const f = fixture(agent); await f.start();
    expect(f.send.disabled).toBe(false);
    f.send.click(); expect(f.send.disabled).toBe(true); expect(f.field.readOnly).toBe(true);
    f.send.dispatchEvent(new MouseEvent('click')); await f.pending();
    expect(f.actions).toEqual([]); expect(f.stop).toHaveBeenCalledOnce();
    await f.resolve();
    expect(f.actions).toEqual([{ kind: 'prompt', text: 'Распознанное сообщение', key: expect.any(String) }]);
    expect(f.messages).toEqual(['Распознанное сообщение']); expect(f.field.value).toBe('');
    expect(f.field.readOnly).toBe(false);
    expect(f.voice.mock.calls.every(([request]) => request.agent === agent)).toBe(true);
  });
  it('includes the existing draft in the same send', async () => {
    const f = fixture(); f.composer.setText('Начало сообщения'); await f.start();
    f.send.click(); await f.pending(); await f.resolve();
    expect(f.actions).toEqual([{ kind: 'prompt', text: 'Начало сообщения Распознанное сообщение', key: expect.any(String) }]);
  });
  it('keeps the normal microphone stop as a draft without sending', async () => {
    const f = fixture(); await f.start(); f.mic.click(); await f.pending(); await f.resolve();
    expect(f.actions).toEqual([]); expect(f.field.value).toBe('Распознанное сообщение');
    expect(f.send.disabled).toBe(false);
  });
  it.each<VoiceResult>([{ ok: false, reason: 'unavailable' }, { ok: true, agent: 'codex', text: ' ' }])('does not send a previous draft after a failed/empty transcription: %j', async (result) => {
    const f = fixture(); f.composer.setText('Сохранить черновик'); await f.start();
    expect(f.send.disabled).toBe(false); f.send.click(); await f.pending(); await f.resolve(result);
    expect(f.actions).toEqual([]); expect(f.field.value).toBe('Сохранить черновик');
    expect(f.field.readOnly).toBe(false);
  });
  it.each(['cancel', 'conversation', 'disabled', 'teardown'] as const)('does not send a late result after %s', async (kind) => {
    const f = fixture(); await f.start(); expect(f.send.disabled).toBe(false);
    f.send.click(); await f.pending();
    if (kind === 'cancel') f.host.querySelector<HTMLButtonElement>('.th-voice__cancel')!.click();
    if (kind === 'conversation') { f.composer.conversationChanged(); f.composer.setText('Другая беседа'); }
    if (kind === 'disabled') f.composer.setDisabled(true);
    if (kind === 'teardown') f.composer.teardown();
    expect(f.field.readOnly).toBe(false);
    await f.resolve(); expect(f.actions).toEqual([]); expect(f.messages).toEqual([]);
    expect(f.field.value).toBe(kind === 'conversation' ? 'Другая беседа' : '');
  });
});

describe('общая кнопка голоса и отправки на телефоне', () => {
  const match = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({ matches: query.includes('coarse') })) as typeof window.matchMedia;
  });
  afterEach(() => { window.matchMedia = match; vi.useRealTimers(); });
  const pointer = (button: HTMLElement, type: string, id = 1, x = 200) =>
    button.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', button: 0, clientX: x, bubbles: true, cancelable: true }));

  it('удержание записывает, отпускание после распознавания отправляет ровно один раз', async () => {
    const f = fixture(); await flush();
    expect(f.mic).toBeNull();
    expect(f.send.disabled).toBe(false);
    pointer(f.send, 'pointerdown'); await flush();
    expect(recordVoice).toHaveBeenCalledOnce();
    pointer(f.send, 'pointerup', 2);
    expect(f.stop).not.toHaveBeenCalled();
    pointer(f.send, 'pointerup'); pointer(f.send, 'lostpointercapture');
    f.send.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await f.pending();
    expect(f.actions).toEqual([]);
    await f.resolve();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.actions).toEqual([{ kind: 'prompt', text: 'Распознанное сообщение', key: expect.any(String) }]);
  });

  it('короткое касание отправляет текст без запроса доступа к микрофону', async () => {
    const f = fixture(); await flush(); f.composer.setText('Текст');
    pointer(f.send, 'pointerdown'); pointer(f.send, 'pointerup'); f.send.click(); await flush();
    expect(recordVoice).not.toHaveBeenCalled();
    expect(f.messages).toEqual(['Текст']);
  });

  it('удержание с черновиком добавляет диктовку и не отправляет исходный текст отдельно', async () => {
    const f = fixture(); await flush(); f.composer.setText('Начало');
    vi.useFakeTimers();
    pointer(f.send, 'pointerdown');
    await vi.advanceTimersByTimeAsync(350);
    pointer(f.send, 'pointerup'); f.send.click();
    vi.useRealTimers();
    await f.pending();
    expect(f.messages).toEqual([]);
    await f.resolve();
    expect(f.messages).toEqual(['Начало Распознанное сообщение']);
  });

  it('отпускание останавливает микрофон сразу, даже когда проверка сервиса ещё идёт', async () => {
    const f = fixture(); await flush();
    let checked!: (result: VoiceResult) => void;
    f.voice.mockImplementationOnce(() => new Promise(resolve => { checked = resolve; }));
    pointer(f.send, 'pointerdown'); await flush();
    pointer(f.send, 'pointerup'); await flush();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.voice).toHaveBeenCalledOnce();
    checked({ ok: true, agent: 'codex', stamp: 'stamp' });
    await f.pending(); await f.resolve();
    expect(f.messages).toEqual(['Распознанное сообщение']);
  });

  it('при смене чата до срабатывания удержания не записывает и не отправляет новый черновик', async () => {
    const f = fixture(); await flush(); f.composer.setText('Первый');
    vi.useFakeTimers();
    pointer(f.send, 'pointerdown');
    f.composer.conversationChanged(); f.composer.setText('Другой чат');
    await vi.advanceTimersByTimeAsync(350);
    pointer(f.send, 'pointerup'); f.send.click();
    expect(recordVoice).not.toHaveBeenCalled();
    expect(f.messages).toEqual([]);
    expect(f.field.value).toBe('Другой чат');
  });

  it.each(['pointercancel', 'lostpointercapture', 'pointermove'])('при %s отменяет без отправки', async event => {
    const f = fixture(); await flush();
    pointer(f.send, 'pointerdown'); await flush();
    pointer(f.send, event, 1, 50); pointer(f.send, 'pointerup'); f.send.click(); await flush();
    expect(f.cancel).toHaveBeenCalled();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.messages).toEqual([]);
  });

  it('отпускание до разрешения микрофона не оставляет запись включённой', async () => {
    const f = fixture(); await flush();
    let ready!: () => void;
    vi.mocked(recordVoice).mockImplementationOnce(() => new Promise(resolve => {
      ready = () => resolve({ stop: f.stop, cancel: f.cancel });
    }));
    pointer(f.send, 'pointerdown'); pointer(f.send, 'pointerup'); ready(); await flush();
    expect(f.cancel).toHaveBeenCalled();
    expect(f.messages).toEqual([]);
  });
});

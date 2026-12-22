import { VOICE_CHUNK_BYTES, VOICE_MAX_BYTES, type VoiceProvider, type VoiceFailure, type VoiceRequest, type VoiceResult } from '@termhub/protocol/voice';
import type { Transport } from './transport';
import { whenCap } from './capabilities';
import { getLang, t } from './i18n';
import { svgIcon } from './ui';
import { recordVoice, type RecordVoice, type VoiceRecording } from './voice-audio';
import { mountVoiceWave } from './voice-wave';
import './chat-voice.css';

export interface VoiceHandle { busy(): boolean; holdEnabled(): boolean; canSubmit(): boolean; submit(): void; refresh(): void; cancel(): void; teardown(): void }
interface Options {
  root: HTMLElement; row: HTMLElement; field: HTMLTextAreaElement; session: string; transport: Transport;
  holdButton?: HTMLButtonElement;
  provider(): VoiceProvider | undefined; allowed(): boolean; changed(): void; busyChanged(): void; submit(): void; record?: RecordVoice;
}
interface Run {
  agent: VoiceProvider; controller: AbortController; phase: 'preparing' | 'recording' | 'transcribing';
  original: string; start: number; end: number; started: number; recording?: VoiceRecording; stamp?: Promise<string>; upload?: string;
  sendAfter?: boolean;
}
class Refused extends Error { constructor(readonly reason: VoiceFailure) { super(reason); } }
export function insertDictation(current: string, original: string, start: number, end: number, text: string): string {
  if (current !== original) start = end = current.length;
  const before = current.slice(0, start), after = current.slice(end);
  return before + (before && !/\s$/.test(before) ? ' ' : '') + text + (after && !/^\s/.test(after) ? ' ' : '') + after;
}
function base64(bytes: Uint8Array): string {
  let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary);
}

export function mountVoice(opts: Options): VoiceHandle {
  const { root, row, field, transport, session } = opts;
  let available = false, disposed = false, active: Run | undefined, errorText = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  const shared = !!opts.holdButton;
  const mic = opts.holdButton ?? document.createElement('button');
  if (!shared) {
    mic.type = 'button'; mic.className = 'th-composer__btn th-composer__mic'; mic.hidden = true;
    row.insertBefore(mic, row.querySelector('.th-composer__send'));
  }
  const bar = document.createElement('div'); bar.className = 'th-voice'; bar.hidden = true;
  const status = document.createElement('span'); status.className = 'th-voice__status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.className = 'th-voice__cancel';
  bar.append(status, dismiss); root.insertBefore(bar, row);
  const wave = mountVoiceWave(); row.insertBefore(wave.el, mic);
  const provider = opts.provider;
  const holdEnabled = (): boolean => shared && available && !!provider() && opts.allowed() && active?.phase !== 'transcribing';
  const label = (agent: VoiceProvider): string => ({ claude: 'Claude', deepseek: 'DeepSeek', codex: 'Codex', gigachat: 'GigaChat' })[agent];
  const render = (): void => {
    const agent = provider();
    const hasVoice = available && !!agent;
    if (!shared) {
      mic.hidden = !hasVoice;
      mic.disabled = !opts.allowed() || active?.phase === 'transcribing';
    }
    const recording = active?.phase === 'recording';
    const listening = !!active && active.phase !== 'transcribing';
    field.readOnly = active?.sendAfter === true || (shared && !!active);
    row.classList.toggle('is-voice-recording', listening); wave.active(listening);
    const draft = !!field.value.trim();
    const icon = shared ? (hasVoice && !draft && !listening ? 'microphone' : 'up') : recording ? 'stop' : 'microphone';
    if (mic.dataset.icon !== icon) { mic.dataset.icon = icon; mic.replaceChildren(svgIcon(icon)); }
    if (shared) {
      mic.classList.toggle('has-hold', hasVoice);
      mic.title = !hasVoice ? t('chat.composer.send') : listening ? t('voice.release') : t(draft ? 'voice.withText' : 'voice.hold');
    } else mic.title = recording ? t('voice.stop') : t('voice.start', { agent: agent ? label(agent) : '' });
    mic.setAttribute('aria-label', mic.title);
    if (!shared) mic.setAttribute('aria-pressed', String(!!active));
    mic.classList.toggle('is-recording', !!active && active.phase !== 'transcribing');
    bar.hidden = !active && !errorText; bar.classList.toggle('is-error', !!errorText);
    dismiss.textContent = t(active ? 'voice.cancel' : 'voice.close');
    if (!active) status.textContent = errorText;
    else {
      const seconds = Math.floor((Date.now() - active.started) / 1000);
      const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      status.textContent = t(shared && recording ? 'voice.held' : `voice.${active.phase}`, { agent: label(active.agent), time });
    }
  };
  const cancelUpload = (run: Run): void => {
    if (run.upload) { const upload = run.upload; run.upload = undefined; void transport.voice?.({ session, agent: run.agent, op: 'cancel', upload }).catch(() => undefined); }
  };
  const cancel = (): void => {
    if (hold) suppressClick = true;
    clearHold();
    const run = active; active = undefined; clearInterval(timer); errorText = '';
    run?.controller.abort(); run?.recording?.cancel(); if (run) cancelUpload(run);
    if (!disposed) { render(); opts.busyChanged(); }
  };
  const current = (run: Run): void => {
    if (disposed || active !== run || run.controller.signal.aborted || provider() !== run.agent || !opts.allowed()) throw new Refused('cancelled');
  };
  const call = async (run: Run, request: VoiceRequest): Promise<Extract<VoiceResult, { ok: true }>> => {
    current(run);
    const result = await transport.voice!(request);
    // Запоздалый start всё равно нужно отменить, иначе слот ждёт TTL.
    if (request.op === 'start' && result.ok && result.upload) run.upload = result.upload;
    current(run);
    if (!result.ok) throw new Refused(result.reason);
    if (result.agent !== run.agent) throw new Refused('changed');
    return result;
  };
  const failed = (run: Run, error: unknown): void => {
    if (active !== run || disposed) { run.recording?.cancel(); cancelUpload(run); return; }
    cancel();
    const reason = error instanceof Refused ? error.reason : error instanceof Error && ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'SecurityError'].includes(error.name) ? 'microphone' : error instanceof Error && ['browser', 'empty', 'microphone'].includes(error.message) ? error.message : 'unavailable';
    if (reason !== 'cancelled') errorText = t(`voice.error.${reason}`, { agent: label(run.agent) });
    render();
  };
  const finish = async (sendAfter = false): Promise<void> => {
    const run = active;
    if (!run || run.phase !== 'recording' || !run.recording || !run.stamp) return;
    run.sendAfter = sendAfter; run.phase = 'transcribing'; render(); opts.busyChanged();
    try {
      const audio = await run.recording.stop(); current(run);
      if (audio.size > VOICE_MAX_BYTES) throw new Refused('limit');
      const stamp = await run.stamp;
      const start = await call(run, { op: 'start', session, agent: run.agent, stamp, size: audio.size, language: getLang() });
      if (!start.upload) throw new Refused('unavailable');
      const upload = start.upload;
      for (let offset = 0; offset < audio.size; offset += VOICE_CHUNK_BYTES) {
        const bytes = new Uint8Array(await audio.slice(offset, offset + VOICE_CHUNK_BYTES).arrayBuffer());
        const ack = await call(run, { op: 'append', session, agent: run.agent, upload, offset, data: base64(bytes) });
        if (ack.offset !== offset + bytes.length) throw new Refused('invalid');
      }
      const result = await call(run, { op: 'finish', session, agent: run.agent, upload });
      run.upload = undefined;
      if (!result.text?.trim()) throw new Refused('empty');
      field.value = insertDictation(field.value, run.original, run.start, run.end, result.text.trim());
      field.setSelectionRange(field.value.length, field.value.length);
      cancel(); opts.changed();
      if (run.sendAfter) opts.submit();
    } catch (error) { failed(run, error); }
  };
  const start = async (): Promise<void> => {
    const agent = provider();
    if (active || disposed || !available || !agent || !opts.allowed() || !transport.voice) return;
    const run: Run = { agent, controller: new AbortController(), phase: 'preparing', original: field.value, start: field.selectionStart, end: field.selectionEnd, started: Date.now() };
    active = run; errorText = ''; render(); opts.busyChanged();
    timer = setInterval(render, 1000);
    // getUserMedia/resume начинается в жесте; отказ сервиса сразу закрывает микрофон.
    const recording = (opts.record ?? recordVoice)(run.controller.signal, () => {
      if (active !== run) return;
      if (run.phase === 'recording') void finish();
      else failed(run, new Refused('limit'));
    }, () => failed(run, new Error('microphone')), (level) => { if (active === run) wave.level(level); })
      .then((rec) => { run.recording = rec; if (active !== run || run.controller.signal.aborted) rec.cancel(); return rec; });
    try {
      run.stamp = call(run, { op: 'check', session, agent }).then(check => {
        if (!check.stamp) throw new Refused('unavailable');
        return check.stamp;
      });
      // На телефоне запись заканчивается при отпускании даже при медленном ответе check.
      // Перед загрузкой звука finish всё равно дожидается подтверждения сервиса.
      if (shared) {
        void run.stamp.catch(error => { if (active === run) failed(run, error); });
        await recording;
      } else await Promise.all([run.stamp, recording]);
      current(run);
      run.phase = 'recording'; run.started = Date.now(); render(); opts.busyChanged();
    } catch (error) { failed(run, error); }
  };
  let hold: { id: number; x: number; delay?: ReturnType<typeof setTimeout> } | undefined;
  let suppressClick = false;
  const clearHold = (): void => { clearTimeout(hold?.delay); hold = undefined; };
  const abortHold = (): void => {
    if (!hold) return;
    cancel();
  };
  if (shared) {
    mic.addEventListener('pointerdown', event => {
      if (hold || active || event.button !== 0) return;
      suppressClick = false;
      if (!holdEnabled()) return;
      const id = event.pointerId;
      hold = { id, x: event.clientX };
      try { mic.setPointerCapture?.(id); }
      catch { abortHold(); return; }
      const begin = (): void => {
        if (hold?.id !== id) return;
        suppressClick = true;
        void start();
      };
      // Обычное касание с текстом должно отправить черновик без запроса микрофона.
      if (field.value.trim()) hold.delay = setTimeout(begin, 300);
      else begin();
    });
    mic.addEventListener('pointermove', event => {
      if (hold?.id === event.pointerId && hold.x - event.clientX >= 72) abortHold();
    });
    mic.addEventListener('pointerup', event => {
      if (hold?.id !== event.pointerId) return;
      clearHold();
      if (active?.phase === 'recording') void finish(true);
      else if (active?.phase === 'preparing') cancel();
    });
    const interrupted = (event: PointerEvent): void => { if (event.pointerId === hold?.id) abortHold(); };
    mic.addEventListener('pointercancel', interrupted);
    mic.addEventListener('lostpointercapture', interrupted);
    mic.addEventListener('contextmenu', event => event.preventDefault());
    mic.addEventListener('click', event => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault(); event.stopImmediatePropagation();
    }, true);
  } else mic.addEventListener('click', () => { if (active?.phase === 'preparing') cancel(); else if (active) void finish(); else void start(); });
  dismiss.addEventListener('click', cancel);
  // Enter иначе нажимает сфокусированный микрофон, а Space нажимает кнопку на keyup.
  const heldKeys = new Set<string>();
  const onVoiceKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (active?.phase !== 'recording' && !heldKeys.has(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const held = heldKeys.has(event.key); heldKeys.add(event.key);
    if (!held && !event.repeat && active?.phase === 'recording') void finish(event.key === 'Enter');
  };
  const releaseVoiceKey = (event: KeyboardEvent): void => {
    if (!heldKeys.delete(event.key)) return;
    event.preventDefault(); event.stopPropagation();
  };
  const clearVoiceKeys = (): void => { heldKeys.clear(); abortHold(); };
  row.addEventListener('keydown', onVoiceKey, true);
  window.addEventListener('keyup', releaseVoiceKey, true); window.addEventListener('blur', clearVoiceKeys);
  const hidden = (): void => { if (document.visibilityState === 'hidden') cancel(); };
  document.addEventListener('visibilitychange', hidden); window.addEventListener('hashchange', cancel); window.addEventListener('pagehide', cancel);
  if (transport.voice) void whenCap('voice', transport).then((yes) => { if (!disposed) { available = yes; render(); if (shared) opts.busyChanged(); } });
  render();
  return {
    busy: () => !!active,
    holdEnabled,
    canSubmit: () => active?.phase === 'recording',
    submit: () => { void finish(true); },
    refresh: () => {
      if ((active && provider() !== active.agent) || ((active || hold) && !opts.allowed())) cancel();
      else render();
    },
    cancel,
    teardown: () => { if (disposed) return; cancel(); disposed = true; row.removeEventListener('keydown', onVoiceKey, true); window.removeEventListener('keyup', releaseVoiceKey, true); window.removeEventListener('blur', clearVoiceKeys); clearVoiceKeys(); document.removeEventListener('visibilitychange', hidden); window.removeEventListener('hashchange', cancel); window.removeEventListener('pagehide', cancel); wave.teardown(); mic.remove(); bar.remove(); },
  };
}

// @vitest-environment happy-dom
// Живая часть чата: опрос экрана, полоса состояния и «Стоп», карточка вопроса, режим,
// модель, контекст и расход, окошко терминала, плашка версии, обрыв связи.
// Транспорт подделан (единственный шов); экраны — по форме провода из interfaces.md.
import type { ActResult, ChatAction, LiveResult, LiveState, NativeCommand, ScreenNative, ScreenState } from '@termhub/protocol/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { healthRows } from '../src/chat-health';
import { mountLive, type LiveHandle, type LiveHost } from '../src/chat-live';
import { setLang, t } from '../src/i18n';
import type { Transport } from '../src/transport';

const mountedTerms: Array<{ opts: unknown; torn: boolean }> = [];
vi.mock('../src/term', () => ({
  mountTerminal: (_root: HTMLElement, _s: string, _t: Transport, opts: unknown) => {
    const rec = { opts, torn: false };
    mountedTerms.push(rec);
    return { focus() {}, teardown: () => { rec.torn = true; } };
  },
}));

const MODES = [
  { id: 'manual', label: 'Ручной' },
  { id: 'plan', label: 'План' },
];
function live(screen: ScreenState, over: Partial<LiveState> = {}): LiveState {
  return { ok: true, agent: 'claude', version: '2.1.322', tested: true, model: 'opus', screen, modes: MODES, models: [{ id: 'opus', label: 'Opus' }], ...over };
}
const IDLE: ScreenState = { kind: 'idle', mode: 'manual' };
const QUESTION: ScreenState = {
  kind: 'question',
  question: {
    stamp: 'S1',
    title: 'Какой файл править?',
    options: [
      { key: '1', label: 'a.ts', selected: true },
      { key: '2', label: 'b.ts' },
    ],
  },
};

interface Fx {
  transport: Transport;
  liveCalls: number;
  acts: ChatAction[];
  next: (r: LiveResult | Error) => void;
  actNext: (r: ActResult | Error) => void;
  usage: { value: unknown };
}
function fixture(first: LiveResult, clientScope: unknown = null): Fx {
  let current: LiveResult | Error = first;
  let actAnswer: ActResult | Error = { ok: true, screen: IDLE };
  const fx: Fx = {
    liveCalls: 0,
    acts: [],
    next: (r) => { current = r; },
    actNext: (r) => { actAnswer = r; },
    usage: { value: { ok: false, reason: 'no-agent', detail: '' } },
    transport: null as unknown as Transport,
  };
  fx.transport = {
    mode: 'lan',
    clientScope,
    live: async () => {
      fx.liveCalls += 1;
      if (current instanceof Error) throw current;
      return current;
    },
    act: async (_s: string, a: ChatAction) => {
      fx.acts.push(a);
      if (actAnswer instanceof Error) throw actAnswer;
      return actAnswer;
    },
    feed: async () => fx.usage.value,
  } as unknown as Transport;
  return fx;
}

const totals = { input: 10, cached: 2000, cacheWrite: 0, output: 500, turns: 3, activeMs: 60_000 };
const USAGE = (context?: { used: number; limit?: number }): unknown => ({
  ok: true, agent: 'claude', total: totals, today: { ...totals, input: 100, cached: 0, output: 900 }, started: 1, last: 2, context,
});

let host: LiveHost;
let wrap: HTMLElement;
let handle: LiveHandle | undefined;
const slot = (): HTMLElement => document.createElement('div');
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  setLang('ru');
  mountedTerms.length = 0;
  document.body.replaceChildren();
  wrap = document.createElement('div');
  host = { status: slot(), question: slot(), terminal: slot(), composer: slot() };
  wrap.append(host.status, host.question, host.terminal, host.composer);
  document.body.append(wrap);
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});
afterEach(() => {
  handle?.teardown();
  handle = undefined;
  vi.useRealTimers();
});

const run = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
async function mount(fx: Fx): Promise<LiveHandle> {
  handle = mountLive(host, 'work', fx.transport);
  await run(0);
  return handle;
}
const q = <T extends HTMLElement = HTMLElement>(sel: string): T | null => document.body.querySelector<T>(sel);
const qa = (sel: string): HTMLElement[] => [...document.body.querySelectorAll<HTMLElement>(sel)];
const toasts = (): string[] => qa('.th-toast').map((n) => n.textContent ?? '');

describe('опрос экрана', () => {
  it('раз в секунду при показанной вкладке и видимой странице; скрыли — стоит', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    expect(fx.liveCalls).toBe(1);
    await run(3000);
    expect(fx.liveCalls).toBe(4);
    // вкладка чата неактивна
    const view = document.createElement('div');
    view.className = 'th-ws-view';
    wrap.replaceWith(view);
    view.append(wrap);
    await run(3000);
    expect(fx.liveCalls).toBe(4);
    view.classList.add('is-active');
    await run(1000);
    expect(fx.liveCalls).toBe(5);
    // страница скрыта
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    await run(3000);
    expect(fx.liveCalls).toBe(5);
  });
});

describe('карточка вопроса с предпросмотром', () => {
  it('показывает назначение Bash, команду и предупреждение перед выбором, обновляет таймер на месте', async () => {
    const body = 'printf "<sample>"';
    const request = (time: string): ScreenState => ({
      kind: 'permission',
      question: {
        stamp: 'bash1', title: 'Показать пример', body, options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }],
        permission: { tool: 'Bash', notice: `Проверить команду. Осталось ${time}` },
      },
    });
    const fx = fixture(live(request('0:51')));
    await mount(fx);
    const card = q('.th-live-q')!;
    const command = card.querySelector('pre')!;
    const yes = card.querySelector('button')!;
    expect(card.textContent).toContain('Разрешить выполнение команды Bash?');
    expect(card.textContent).toContain('Показать пример');
    expect(command.textContent).toBe(body);
    expect(command.childElementCount).toBe(0);
    expect([...card.children].map((n) => n.textContent)).toEqual([
      'Разрешить выполнение команды Bash?', 'Показать пример', body, 'Проверить команду. Осталось 0:51', 'YesNo',
    ]);
    yes.focus();
    command.scrollTop = 90;
    fx.next(live(request('0:50')));
    await run(1000);
    expect(card.textContent).toContain('0:50');
    expect(q('.th-live-q')).toBe(card);
    expect(document.activeElement).toBe(yes);
    expect(command.scrollTop).toBe(90);
    expect(fx.acts).toEqual([]);
    yes.click();
    await run();
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'bash1', option: '1' }]);
  });

  it('текст рамки агента стоит в карточке под вариантами', async () => {
    const fx = fixture(
      live({
        kind: 'question',
        question: {
          stamp: 's1',
          title: 'Approve the changelog?',
          options: [{ key: '1', label: 'Approve', selected: true }, { key: '2', label: 'Needs changes' }],
          preview: '[0.3.0]\n\nAdded',
        },
      }),
    );
    await mount(fx);
    expect(q('.th-live-q__preview')!.textContent).toBe('[0.3.0]\n\nAdded');
    expect(document.body.querySelectorAll('.th-live-q__opt')).toHaveLength(2);
  });
});

describe('полоса состояния', () => {
  it('предупреждение агента с экрана стоит строкой, пока агент его показывает', async () => {
    const fx = fixture(live({ kind: 'idle', notices: ['Heads up, less than 25% of your weekly limit left.'] }));
    await mount(fx);
    const warn = q('.th-live__warn')!;
    expect(warn.textContent).toBe('⚠ Heads up, less than 25% of your weekly limit left.');
    fx.next(live({ kind: 'idle' }));
    await run(1000);
    expect(q('.th-live__warn')).toBeNull();
  });

  it('называет состояние, время работы и очередь; «Стоп» — только при работе и шлёт interrupt', async () => {
    const fx = fixture(live({ kind: 'idle', mode: 'manual' }));
    await mount(fx);
    expect(q('.th-live__state')!.textContent).toContain(t('chat.live.idle'));
    expect(q('.th-live__stop')!.hidden).toBe(true);

    fx.next(live({ kind: 'working', status: 'Thinking…', elapsed: 65, queued: 2 }));
    await run(1000);
    // Слово состояния — то, что рисует агент; время — как у агента.
    expect(q('.th-live__state')!.textContent).toBe('Thinking… · 1m 5s');
    fx.next(live({ kind: 'working', elapsed: 65 }));
    await run(1000);
    expect(q('.th-live__state')!.textContent).toBe(`${t('chat.live.working')} · 1m 5s`);
    fx.next(live({ kind: 'working', status: 'Thinking…', elapsed: 65, queued: 2 }));
    await run(1000);
    expect(q('.th-live__queued')!.textContent).toBe(t('chat.live.queued', { n: 2 }));
    const stop = q<HTMLButtonElement>('.th-live__stop')!;
    expect(stop.hidden).toBe(false);
    fx.actNext({ ok: true, screen: IDLE });
    stop.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'interrupt' }]);

    fx.next(live({ kind: 'question', question: QUESTION.question }));
    await run(1000);
    expect(q('.th-live__state')!.textContent).toContain(t('chat.live.asking'));
    expect(q('.th-live__queued')!.hidden).toBe(true);
  });

  it('смена состояния сообщает подписчику changed=true, то же состояние — false', async () => {
    const fx = fixture(live(IDLE));
    const calls: boolean[] = [];
    handle = mountLive(host, 'work', fx.transport, (_s, changed) => calls.push(changed));
    await run(0);
    fx.next(live({ kind: 'working' }));
    await run(1000);
    await run(1000);
    expect(calls).toEqual([true, true, false]);
  });
});

describe('карточка вопроса', () => {
  it('текст и кнопка на вариант; нажатие шлёт answer с отпечатком, пришедшим с агента', async () => {
    const fx = fixture(live(QUESTION));
    await mount(fx);
    expect(q('.th-live-q__title')!.textContent).toBe('Какой файл править?');
    const opts = qa('.th-live-q__opt');
    expect(opts.map((o) => o.textContent)).toEqual(['a.ts', 'b.ts']);
    fx.actNext({ ok: true, screen: IDLE });
    opts[1]!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'S1', option: '2' }]);
    // ответ принят — карточка гаснет по экрану из ответа
    expect(q('.th-live-q')).toBeNull();
  });

  it('запрос разрешения показывает тело (команду) над вариантами', async () => {
    const screen: ScreenState = {
      kind: 'permission',
      question: { stamp: 'P', title: 'Выполнить команду?', body: 'rm -rf build', options: [{ key: '1', label: 'Да' }, { key: '3', label: 'Нет' }] },
    };
    await mount(fixture(live(screen)));
    expect(q('.th-live-q__body')!.textContent).toBe('rm -rf build');
    expect(qa('.th-live-q__opt')).toHaveLength(2);
  });

  it('свободный ответ — только там, где экран его объявил', async () => {
    const withFree: ScreenState = {
      kind: 'question',
      question: {
        stamp: 'F', title: 'Что дальше?', freeText: true,
        options: [{ key: '1', label: 'Да' }, { key: '4', label: 'Type something', free: true }],
      },
    };
    const fx = fixture(live(withFree));
    await mount(fx);
    expect(qa('.th-live-q__opt').map((o) => o.textContent)).toEqual(['Да']); // свободный вариант — не кнопка
    const input = q<HTMLInputElement>('.th-live-q__free input, .th-live-q__free textarea')!;
    input.value = 'свой текст';
    fx.actNext({ ok: true, screen: IDLE });
    q<HTMLButtonElement>('.th-live-q__free button')!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'F', text: 'свой текст' }]);

    handle!.teardown();
    host.question.replaceChildren();
    const plain = fixture(live(QUESTION));
    await mount(plain);
    expect(q('.th-live-q__free')).toBeNull();
  });

  it('несколько отметок: щелчок сразу ставит отметку у агента, «Ответить» шлёт отмеченное на экране', async () => {
    const multi = (c: boolean): ScreenState => ({
      kind: 'question',
      question: {
        stamp: 'M', title: 'Что включить?', multi: true,
        options: [{ key: '1', label: 'A', checked: true, selected: true }, { key: '2', label: 'B', checked: false }, { key: '3', label: 'C', checked: c }],
      },
    });
    const fx = fixture(live(multi(false)));
    await mount(fx);
    const opts = qa('.th-live-q__opt');
    // Галочки, а не выбор: указатель агента не подсвечен, без отметки рамки нет.
    expect(q('.th-live-q__multi')).not.toBeNull();
    expect(opts.every((o) => o.classList.contains('is-check') && !o.classList.contains('is-pointer'))).toBe(true);
    expect(opts.map((o) => o.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    fx.actNext({ ok: true, screen: multi(true) });
    opts[2]!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'mark', stamp: 'M', option: '3', on: true }]);
    // Та же карточка, отметка — с экрана агента.
    expect(qa('.th-live-q__opt')[2]).toBe(opts[2]);
    expect(opts[2]!.getAttribute('aria-checked')).toBe('true');
    fx.actNext({ ok: true, screen: IDLE });
    q<HTMLButtonElement>('.th-live-q__submit')!.click();
    await run(0);
    expect(fx.acts[1]).toEqual({ kind: 'answer', stamp: 'M', options: ['1', '3'] });
  });

  it('stale: «вопрос уже не актуален» и немедленное перечитывание экрана', async () => {
    const fx = fixture(live(QUESTION));
    await mount(fx);
    const before = fx.liveCalls;
    fx.actNext({ ok: false, reason: 'stale', detail: 'screen changed' });
    fx.next(live(IDLE));
    qa('.th-live-q__opt')[0]!.click();
    await run(0);
    expect(toasts()).toContain(t('chat.live.stale'));
    expect(fx.liveCalls).toBe(before + 1);
    expect(q('.th-live-q')).toBeNull();
  });

  it('вопрос исчез с экрана (ответили в терминале) — карточка гаснет', async () => {
    const fx = fixture(live(QUESTION));
    await mount(fx);
    expect(q('.th-live-q')).not.toBeNull();
    fx.next(live(IDLE));
    await run(1000);
    expect(q('.th-live-q')).toBeNull();
  });

  it('гость: карточка видна, кнопки неактивны с подписью; Стоп, режима, модели и сжатия нет', async () => {
    const fx = fixture(live(QUESTION), { write: false, files: false });
    await mount(fx);
    expect(qa('.th-live-q__opt').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(q('.th-live-q__readonly')!.textContent).toBe(t('chat.live.viewOnly'));
    fx.next(live({ kind: 'working', mode: 'manual' }));
    await run(1000);
    for (const sel of ['.th-live__stop', '.th-live__mode', '.th-live__model', '.th-live__compact']) {
      const el = q(sel);
      expect(el === null || el.hidden, sel).toBe(true);
    }
  });
});

describe('все виды вопросов', () => {
  const HINTED: ScreenState = {
    kind: 'question',
    question: {
      stamp: 'H', title: 'Какой цвет?', freeText: true,
      options: [
        { key: '1', label: 'Red', hint: 'Bold and energetic.', selected: true },
        { key: '2', label: 'Blue', hint: 'Calm and cool.' },
        { key: '3', label: 'None of the above', hint: 'Optionally, add details in notes (tab)' },
      ],
    },
  };

  it('пояснение показано под подписью варианта; вариант без пояснения — одна подпись', async () => {
    const fx = fixture(live(HINTED));
    await mount(fx);
    const opts = qa('.th-live-q__opt');
    expect(opts.map((o) => o.querySelector('.th-live-q__opt-label')!.textContent)).toEqual(['Red', 'Blue', 'None of the above']);
    expect(opts.map((o) => o.querySelector('.th-live-q__opt-hint')?.textContent)).toEqual([
      'Bold and energetic.', 'Calm and cool.', 'Optionally, add details in notes (tab)',
    ]);
    // подпись стоит выше пояснения
    expect(opts[0]!.firstElementChild!.className).toBe('th-live-q__opt-label');
    handle!.teardown();
    host.question.replaceChildren();
    await mount(fixture(live(QUESTION)));
    expect(q('.th-live-q__opt-hint')).toBeNull();
  });

  it('свой ответ без отдельного варианта (Codex): пункт с полем после вариантов, текст уходит без клавиши варианта', async () => {
    const fx = fixture(live(HINTED, { agent: 'codex' }));
    await mount(fx);
    const item = q('.th-live-q__free')!;
    expect(item.querySelector('.th-live-q__free-label')!.textContent).toBe(t('chat.live.ownAnswer'));
    expect(item.previousElementSibling!.classList.contains('th-live-q__opt')).toBe(true);
    item.querySelector<HTMLInputElement>('input')!.value = 'teal';
    fx.actNext({ ok: true, screen: IDLE });
    item.querySelector<HTMLButtonElement>('button')!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'H', text: 'teal' }]);
  });

  it('свой ответ и «Chat about this» — отдельными пунктами на своих местах, как у агента', async () => {
    const screen: ScreenState = {
      kind: 'question',
      question: {
        stamp: 'C', title: 'Что дальше?', freeText: true,
        options: [
          { key: '1', label: 'Да', hint: 'Продолжить' },
          { key: '2', label: 'Type something.', free: true },
          { key: '3', label: 'Chat about this' },
        ],
      },
    };
    await mount(fixture(live(screen)));
    const items = [...q('.th-live-q__opts')!.children].map((c) => c.className.split(' ')[0]);
    expect(items).toEqual(['th-live-q__opt', 'th-live-q__free', 'th-live-q__opt']);
    expect(q('.th-live-q__free-label')!.textContent).toBe('Type something.');
    expect(qa('.th-live-q__opt').map((o) => o.querySelector('.th-live-q__opt-label')!.textContent)).toEqual(['Да', 'Chat about this']);
  });

  it('свой вариант вопроса с отметками: поле с галочкой, текст уходит действием mark и приходит с экрана', async () => {
    const multi = (label: string, typed: boolean): ScreenState => ({
      kind: 'question',
      question: {
        stamp: 'M3', title: 'Что включить?', multi: true, freeText: true,
        options: [
          { key: '1', label: 'A', checked: false },
          { key: '2', label, checked: typed, free: true, ...(typed ? { typed: true } : {}) },
        ],
      },
    });
    const fx = fixture(live(multi('Type something', false)));
    await mount(fx);
    const own = q('.th-live-q__opt.is-own')!;
    const input = own.querySelector<HTMLInputElement>('.th-live-q__input')!;
    expect(q('.th-live-q__free')).toBeNull();
    expect(own.getAttribute('aria-checked')).toBe('false');
    expect(input.value).toBe('');
    input.value = ' своё ';
    fx.actNext({ ok: true, screen: multi('своё', true) });
    own.querySelector<HTMLButtonElement>('.th-live-q__send')!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'mark', stamp: 'M3', option: '2', on: true, text: 'своё' }]);
    expect(own.getAttribute('aria-checked')).toBe('true');
    expect(input.value).toBe('своё');
  });

  it('несколько отметок с пояснениями: кнопка «Ответить» на месте', async () => {
    const multi: ScreenState = {
      kind: 'question',
      question: { stamp: 'M2', title: 'Что включить?', multi: true, options: [{ key: '1', label: 'A', hint: 'первое', checked: false }, { key: '2', label: 'B', checked: false }] },
    };
    const fx = fixture(live(multi));
    await mount(fx);
    expect(q('.th-live-q__submit')!.textContent).toBe(t('chat.live.answer'));
    q<HTMLButtonElement>('.th-live-q__submit')!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'M2', options: [] }]);
  });

  it('гость: поле своего ответа и кнопки неактивны', async () => {
    await mount(fixture(live(HINTED), { write: false, files: false }));
    expect(q<HTMLInputElement>('.th-live-q__free input')!.disabled).toBe(true);
    expect(qa('.th-live-q__opt').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe('ожидающий вопрос', () => {
  const PENDING: ScreenState = { kind: 'idle', mode: 'manual', pending: true };

  it('пока вопрос ждёт — кнопка «Вопрос агента» в месте над полем ввода; нажатие просит показать и открывает карточку', async () => {
    const fx = fixture(live(PENDING, { agent: 'codex' }));
    await mount(fx);
    const btn = host.question.querySelector<HTMLButtonElement>('.th-live-q__pending')!;
    expect(btn.textContent).toBe(t('chat.live.pendingQuestion'));
    expect(q('.th-live-q')).toBeNull();
    await run(1000); // кнопка видна, пока вопрос ждёт
    expect(host.question.querySelector('.th-live-q__pending')).toBe(btn);
    fx.actNext({ ok: true, screen: QUESTION });
    btn.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'show-question' }]);
    expect(q('.th-live-q__title')!.textContent).toBe('Какой файл править?');
    expect(q('.th-live-q__pending')).toBeNull();
  });

  it('признака нет — кнопки нет; признак пропал — кнопка уходит', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    expect(q('.th-live-q__pending')).toBeNull();
    fx.next(live(PENDING));
    await run(1000);
    expect(q('.th-live-q__pending')).not.toBeNull();
    fx.next(live(IDLE));
    await run(1000);
    expect(q('.th-live-q__pending')).toBeNull();
  });

  it('вопрос не открылся — тост, кнопка остаётся', async () => {
    const fx = fixture(live(PENDING));
    await mount(fx);
    fx.actNext({ ok: false, reason: 'stale', detail: 'the pending question did not open' });
    q<HTMLButtonElement>('.th-live-q__pending')!.click();
    await run(0);
    expect(toasts()).toContain(t('chat.live.pendingFailed'));
    expect(q('.th-live-q__pending')).not.toBeNull();
  });

  it('гость видит кнопку неактивной с подписью «только просмотр»', async () => {
    const fx = fixture(live(PENDING), { write: false, files: false });
    await mount(fx);
    const btn = q<HTMLButtonElement>('.th-live-q__pending')!;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe(t('chat.live.viewOnly'));
    btn.click();
    await run(0);
    expect(fx.acts).toEqual([]);
  });
});

describe('полоса шагов над вопросом', () => {
  const SERIES: ScreenState = {
    kind: 'question',
    question: {
      stamp: 'Q2', title: 'Какой цвет?', step: 2,
      steps: [
        { label: 'Животное', done: true },
        { label: 'Цвет', current: true },
        { label: 'Размер' },
        { label: 'Submit', submit: true },
      ],
      options: [{ key: '1', label: 'Красный' }, { key: '2', label: 'Синий' }],
    },
  };

  it('названия шагов, отвеченный и текущий помечены, «2 из 3» считает только вопросы; полоса стоит над текстом вопроса', async () => {
    await mount(fixture(live(SERIES)));
    const steps = qa('.th-live-q__step');
    expect(steps.map((s) => s.textContent)).toEqual(['Животное', 'Цвет', 'Размер', 'Submit']);
    expect(steps.map((s) => s.classList.contains('is-done'))).toEqual([true, false, false, false]);
    expect(steps.map((s) => s.getAttribute('aria-current'))).toEqual([null, 'step', null, null]);
    expect(steps[3]!.classList.contains('is-submit')).toBe(true);
    expect(q('.th-live-q__count')!.textContent).toBe(t('chat.live.stepOf', { n: 2, m: 3 }));
    const bar = q('.th-live-q__steps')!;
    expect(bar.compareDocumentPosition(q('.th-live-q__title')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('нажатие на шаг шлёт step с отпечатком и номером; текущий шаг не нажимается', async () => {
    const fx = fixture(live(SERIES));
    await mount(fx);
    const steps = qa('.th-live-q__step') as HTMLButtonElement[];
    expect(steps[1]!.disabled).toBe(true);
    fx.actNext({ ok: true, screen: { kind: 'question', question: { ...SERIES.question!, stamp: 'Q3', title: 'Какой размер?', step: 3 } } });
    steps[2]!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'step', stamp: 'Q2', to: 3 }]);
    expect(q('.th-live-q__title')!.textContent).toBe('Какой размер?');
    expect(q('.th-live-q__count')!.textContent).toBe(t('chat.live.stepOf', { n: 3, m: 3 }));
  });

  it('шаг отправки: то, что рисует агент, счётчика «N из M» нет, кнопки вариантов — отправка и отмена', async () => {
    const review: ScreenState = {
      kind: 'question',
      question: {
        stamp: 'R', title: 'Ready to submit your answers?', body: 'Review your answers', step: 4,
        steps: [...SERIES.question!.steps!.slice(0, 3).map((s) => ({ label: s.label, done: true })), { label: 'Submit', submit: true, current: true }],
        options: [{ key: '1', label: 'Submit answers' }, { key: '2', label: 'Cancel' }],
      },
    };
    const fx = fixture(live(review));
    await mount(fx);
    expect(q('.th-live-q__count')).toBeNull();
    expect(q('.th-live-q__body')!.textContent).toBe('Review your answers');
    qa('.th-live-q__opt')[0]!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'answer', stamp: 'R', option: '1' }]);
  });

  it('одиночный вопрос: название показано, счётчика и перехода нет; вопрос без полосы — полосы нет', async () => {
    const single: ScreenState = { kind: 'question', question: { ...QUESTION.question!, steps: [{ label: 'Файл', current: true }], step: 1 } };
    await mount(fixture(live(single)));
    expect(qa('.th-live-q__step').map((s) => s.textContent)).toEqual(['Файл']);
    expect(q('.th-live-q__count')).toBeNull();
    handle!.teardown();
    host.question.replaceChildren();
    await mount(fixture(live(QUESTION)));
    expect(q('.th-live-q__steps')).toBeNull();
  });

  it('экран не выделил текущий шаг или гость — шаги не нажимаются', async () => {
    const blind: ScreenState = { kind: 'question', question: { ...SERIES.question!, step: undefined, steps: SERIES.question!.steps!.map(({ current: _c, ...s }) => s) } };
    await mount(fixture(live(blind)));
    expect((qa('.th-live-q__step') as HTMLButtonElement[]).every((b) => b.disabled)).toBe(true);
    expect(q('.th-live-q__count')).toBeNull();
    handle!.teardown();
    host.question.replaceChildren();
    await mount(fixture(live(SERIES), { write: false, files: false }));
    expect((qa('.th-live-q__step') as HTMLButtonElement[]).every((b) => b.disabled)).toBe(true);
  });
});

describe('место карточки', () => {
  it('ряд управления встаёт перед местом вопроса: карточка — между ним и полем ввода', async () => {
    wrap.replaceChildren(host.status, host.terminal, host.question, host.composer);
    await mount(fixture(live(QUESTION)));
    expect(host.question.previousElementSibling!.classList.contains('th-live__controls')).toBe(true);
    expect(host.question.nextElementSibling).toBe(host.composer);
    expect(host.question.querySelector('.th-live-q')).not.toBeNull();
  });
});

describe('агента в панели нет', () => {
  it('ответ `no-agent` называет агента отсутствующим; иной отказ и обрыв — нет; состояние вернулось — снова есть', async () => {
    const fx = fixture(live(IDLE));
    const h = await mount(fx);
    const seen: boolean[] = [];
    h.subscribe(() => seen.push(h.absent()));
    expect(h.absent()).toBe(false);
    fx.next({ ok: false, reason: 'no-agent', detail: 'the agent has left the pane' });
    await run(1000);
    expect(h.absent()).toBe(true);
    expect(h.state()).toBeNull();
    expect(seen.at(-1)).toBe(true);
    fx.next({ ok: false, reason: 'lookup-failed', detail: 'tmux' });
    await run(1000);
    expect(h.absent()).toBe(false);
    fx.next({ ok: false, reason: 'no-agent', detail: '' });
    await run(1000);
    expect(h.absent()).toBe(true);
    fx.next(new Error('offline'));
    await run(1000);
    expect(h.absent()).toBe(true); // обрыв ничего не говорит об агенте
    fx.next(live(IDLE));
    await run(1000);
    expect(h.absent()).toBe(false);
    expect(seen.at(-1)).toBe(false);
  });
});

describe('окно терминала закрылось', () => {
  it('сообщает оболочке: кнопкой окна и «Скрыть терминал» — byButton, само после узнанного экрана — нет', async () => {
    const closed: boolean[] = [];
    host.onTerminalClosed = (byButton) => closed.push(byButton);
    const fx = fixture(live({ kind: 'unknown' }));
    await mount(fx);
    await run(1000); // два неузнанных кадра — окно открыто
    expect(q<HTMLElement>('.th-chat-term')!.hidden).toBe(false);
    expect(closed).toEqual([]);
    q<HTMLButtonElement>('.th-chat-term__close')!.click();
    expect(closed).toEqual([true]);
    q<HTMLButtonElement>('.th-live__term-btn')!.click(); // открыл сам
    expect(closed).toEqual([true]);
    q<HTMLButtonElement>('.th-live__term-btn')!.click(); // скрыл сам
    expect(closed).toEqual([true, true]);
    // новый эпизод: экран узнан, снова неузнан — окно открывается и само сворачивается
    fx.next(live(IDLE));
    await run(2000);
    fx.next(live({ kind: 'unknown' }));
    await run(2000);
    expect(q<HTMLElement>('.th-chat-term')!.hidden).toBe(false);
    fx.next(live(IDLE));
    await run(2000);
    expect(q<HTMLElement>('.th-chat-term')!.hidden).toBe(true);
    expect(closed).toEqual([true, true, false]);
  });
});

describe('режим', () => {
  it('показывает промежуточный диалог Claude и ждёт нажатия кнопки', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    fx.actNext({ ok: true, screen: { kind: 'menu', menu: 'notice', native: {
      stamp: 'notice1', command: 'notice', id: 'notice', title: 'Changes to auto mode', body: 'Gateway details',
      entries: [], controls: [{ id: 'continue', label: 'Continue' }, { id: 'cancel', label: 'Cancel' }],
    } } });
    const select = q<HTMLSelectElement>('.th-live__mode')!;
    select.value = 'plan';
    select.dispatchEvent(new Event('change'));
    await run();
    expect(q('.th-native')?.textContent).toContain('Gateway details');
    expect(q('[data-control="continue"]')?.textContent).toBe('Продолжить');
    expect(q('[data-control="cancel"]')?.textContent).toBe('Отмена');
    expect(q<HTMLElement>('.th-chat-term')!.hidden).toBe(true);
    expect(toasts()).toEqual([]);
    expect(fx.acts).toEqual([{ kind: 'mode', to: 'plan' }]);
  });

  it('показывает режим с экрана; после выбора — фактический из ответа; не совпал — тост и сбой', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    const select = q<HTMLSelectElement>('.th-live__mode')!;
    expect(select.value).toBe('manual');
    fx.actNext({ ok: true, screen: { kind: 'idle', mode: 'manual' } }); // агент остался в прежнем
    select.value = 'plan';
    select.dispatchEvent(new Event('change'));
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'mode', to: 'plan' }]);
    expect(toasts().some((x) => x.includes('Ручной'))).toBe(true);
    expect(q<HTMLSelectElement>('.th-live__mode')!.value).toBe('manual');
    expect(healthRows()[0]).toMatchObject({ session: 'work', counts: { mode: 1 } });

    fx.actNext({ ok: true, screen: { kind: 'idle', mode: 'plan' } });
    q<HTMLSelectElement>('.th-live__mode')!.value = 'plan';
    q('.th-live__mode')!.dispatchEvent(new Event('change'));
    await run(0);
    expect(q<HTMLSelectElement>('.th-live__mode')!.value).toBe('plan');
    expect(healthRows()[0]!.counts.mode).toBe(1);
  });
});

describe('модель', () => {
  it('названа; смена шлёт model с пустым to, меню агента открывается окошком терминала без сбоя', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    expect(q('.th-live__model')!.textContent).toContain('Opus');
    fx.actNext({ ok: true, screen: { kind: 'menu', menu: 'model' } });
    q<HTMLButtonElement>('.th-live__model')!.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'model', to: '' }]);
    await run(0);
    expect(mountedTerms).toHaveLength(1);
    expect(mountedTerms[0]!.opts).toMatchObject({ embedded: true, passive: true });
    expect(healthRows()).toEqual([]);
    // выбрали в меню — состояние свежее: модель названа новая, окошко свернулось
    fx.next(live({ kind: 'idle', mode: 'manual' }, { model: 'sonnet', models: [{ id: 'sonnet', label: 'Sonnet' }] }));
    await run(2000); // узнан два опроса подряд
    expect(q('.th-live__model')!.textContent).toContain('Sonnet');
    expect(mountedTerms[0]!.torn).toBe(true);
  });

  it('меню не появилось — тост и запись сбоя', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    fx.actNext({ ok: true, screen: IDLE });
    q<HTMLButtonElement>('.th-live__model')!.click();
    await run(0);
    expect(toasts()).toContain(t('chat.live.modelNoMenu'));
    expect(healthRows()[0]).toMatchObject({ counts: { model: 1 } });
  });

  it('у Codex модель называет экран', async () => {
    await mount(fixture(live({ kind: 'idle', model: 'gpt-5-codex' }, { agent: 'codex', model: undefined, models: [] })));
    expect(q('.th-live__model')!.textContent).toContain('gpt-5-codex');
  });
});

describe('контекст и расход', () => {
  it('доля занятого и расход за сегодня; в подсказке — занято из предела и расход беседы', async () => {
    const fx = fixture(live(IDLE));
    fx.usage.value = USAGE({ used: 84_000, limit: 200_000 });
    await mount(fx);
    const ctx = q('.th-live__ctx')!;
    expect(ctx.textContent).toContain('42%');
    expect(ctx.textContent).toContain('1.0k'); // сегодня: 100 + 900
    expect(ctx.title).toContain('84.0k');
    expect(ctx.title).toContain('200.0k');
    expect(ctx.title).toContain('2.5k'); // вся беседа: 10 + 2000 + 500
  });

  it('вид показан после монтажа (переход на сессию): контекст и расход приходят с первым опросом, а не через 30 с', async () => {
    const fx = fixture(live(IDLE));
    fx.usage.value = USAGE({ used: 84_000, limit: 200_000 });
    const view = document.createElement('div');
    view.className = 'th-ws-view'; // ещё не показан: рабочее пространство покажет его следом
    view.append(wrap);
    document.body.append(view);
    handle = mountLive(host, 'work', fx.transport);
    await run(0);
    expect(fx.liveCalls).toBe(0);
    view.classList.add('is-active');
    await run(1100);
    expect(q('.th-live__ctx')!.textContent).toContain('42%');
  });

  it('расход не ответил из-за обрыва — следующий опрос спрашивает снова', async () => {
    const fx = fixture(live(IDLE));
    let fail = true;
    const feed = fx.transport.feed;
    fx.transport.feed = (async (...a: Parameters<typeof feed>) => {
      if (fail) throw new Error('network');
      return feed(...a);
    }) as typeof feed;
    fx.usage.value = USAGE({ used: 84_000, limit: 200_000 });
    await mount(fx);
    expect(q('.th-live__ctx')!.textContent).toContain('—');
    fail = false;
    await run(1100);
    expect(q('.th-live__ctx')!.textContent).toContain('42%');
  });

  it('предел неизвестен — число занятых токенов; нет данных — прочерк', async () => {
    const fx = fixture(live(IDLE));
    fx.usage.value = USAGE({ used: 84_000 });
    await mount(fx);
    expect(q('.th-live__ctx')!.textContent).toContain('84.0k');
    expect(q('.th-live__ctx')!.textContent).not.toContain('%');
    handle!.teardown();
    fx.usage.value = USAGE(undefined);
    await mount(fx);
    expect(q('.th-live__ctx')!.textContent).toContain('—');
  });

  it('сжатие шлёт compact и неактивно, пока агент работает', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    const btn = q<HTMLButtonElement>('.th-live__compact')!;
    expect(btn.disabled).toBe(false);
    fx.actNext({ ok: true, screen: { kind: 'working' } });
    btn.click();
    await run(0);
    expect(fx.acts).toEqual([{ kind: 'compact' }]);
    expect(q<HTMLButtonElement>('.th-live__compact')!.disabled).toBe(true);
  });
});

describe('окошко терминала', () => {
  it('unknown: ни карточки, ни переключателей; сбой пишется один раз; окошко открыто', async () => {
    const fx = fixture(live({ kind: 'unknown' }));
    await mount(fx);
    await run(3000);
    expect(q('.th-live-q')).toBeNull();
    for (const sel of ['.th-live__mode', '.th-live__model', '.th-live__compact', '.th-live__stop']) {
      const el = q(sel);
      expect(el === null || el.hidden, sel).toBe(true);
    }
    expect(mountedTerms).toHaveLength(1);
    expect(healthRows()[0]).toMatchObject({ agent: 'claude', version: '2.1.322', counts: { unknown: 1 } });
  });

  it('menu открывает окошко без записи сбоя; экран узнан — окошко сворачивается', async () => {
    const fx = fixture(live({ kind: 'menu', menu: 'resume' }));
    await mount(fx);
    await run(1000);
    expect(mountedTerms).toHaveLength(1);
    expect(healthRows()).toEqual([]);
    fx.next(live(IDLE));
    await run(2000);
    expect(mountedTerms[0]!.torn).toBe(true);
  });

  it('«Показать терминал» открывает в любой момент и держит, пока не скрыли', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    const btn = q<HTMLButtonElement>('.th-live__term-btn')!;
    expect(btn.textContent).toBe(t('chat.live.showTerm'));
    btn.click();
    await run(0);
    expect(mountedTerms).toHaveLength(1);
    await run(2000); // экран знаком, но окошко открыл человек
    expect(mountedTerms[0]!.torn).toBe(false);
    expect(q('.th-live__term-btn')!.textContent).toBe(t('chat.live.hideTerm'));
    q<HTMLButtonElement>('.th-live__term-btn')!.click();
    await run(0);
    expect(mountedTerms[0]!.torn).toBe(true);
  });
  it('окно, открывшееся само на неузнанном экране, фокус у поля ввода не забирает; открытое кнопкой — берёт', async () => {
    const fx = fixture(live({ kind: 'unknown' }));
    await mount(fx);
    await run(1000);
    expect(mountedTerms[0]!.opts).toMatchObject({ autofocus: false });
    q<HTMLButtonElement>('.th-chat-term__close')!.click();
    q<HTMLButtonElement>('.th-live__term-btn')!.click();
    await run(0);
    expect(mountedTerms[1]!.opts).toMatchObject({ autofocus: true });
  });

  it('закрытое кнопкой окно само не возвращается, пока экран не стал знакомым и снова неузнанным', async () => {
    const fx = fixture(live({ kind: 'unknown' }));
    await mount(fx);
    await run(1000);
    expect(mountedTerms).toHaveLength(1);
    q<HTMLButtonElement>('.th-chat-term__close')!.click();
    expect(mountedTerms[0]!.torn).toBe(true);
    expect(q('.th-live__term-btn')!.textContent).toBe(t('chat.live.showTerm'));
    await run(3000); // экран всё ещё не узнан
    expect(mountedTerms).toHaveLength(1);
    fx.next(live(IDLE));
    await run(2000);
    fx.next(live({ kind: 'unknown' }));
    await run(2000);
    expect(mountedTerms).toHaveLength(2);
    expect(mountedTerms[1]!.torn).toBe(false);
  });

  it('открытое вручную окно закрывается своей кнопкой и не держится дальше', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    q<HTMLButtonElement>('.th-live__term-btn')!.click();
    await run(0);
    q<HTMLButtonElement>('.th-chat-term__close')!.click();
    await run(2000);
    expect(mountedTerms).toHaveLength(1);
    expect(mountedTerms[0]!.torn).toBe(true);
  });

  it('шапка окна называет причину: текст распознавания, название меню, «открыто вручную», а без причины — «не узнан»', async () => {
    const why = (): string => q('.th-chat-term__why')!.textContent ?? '';
    const fx = fixture(live({ kind: 'unknown', why: 'no input box under the footer' }));
    await mount(fx);
    await run(1000);
    expect(why()).toBe(`${t('chat.term.why')} no input box under the footer`);
    expect(healthRows()[0]).toMatchObject({ session: 'work', why: 'no input box under the footer' });
    expect(healthRows()[0]!.whyAt).toBeGreaterThan(0);
    fx.next(live({ kind: 'unknown' }));
    await run(1000);
    expect(why()).toBe(t('chat.term.whyUnknown'));
    fx.next(live({ kind: 'menu', menu: 'resume' }));
    await run(1000);
    expect(why()).toBe(t('chat.term.whyMenu', { menu: 'resume' }));
    fx.next(live(IDLE));
    await run(2000);
    q<HTMLButtonElement>('.th-live__term-btn')!.click();
    await run(0);
    expect(why()).toBe(t('chat.term.whyManual'));
  });
});

describe('вид не скачет', () => {
  const UNKNOWN: ScreenState = { kind: 'unknown', why: 'footer not found' };
  const termShown = (): boolean => !q('.th-chat-term')!.hidden;

  it('одиночный неузнанный кадр между узнанными окно не открывает и состояние на экране не трогает', async () => {
    const fx = fixture(live(IDLE));
    const h = await mount(fx);
    const seen: string[] = [];
    h.subscribe((s, changed) => seen.push(`${s?.screen.kind ?? 'null'}:${changed}`));
    fx.next(live(UNKNOWN));
    await run(1000);
    expect(termShown()).toBe(false);
    expect(mountedTerms).toHaveLength(0);
    expect(h.state()!.screen.kind).toBe('idle');
    expect(q('.th-live__state')!.textContent).toBe(t('chat.live.idle'));
    expect(q('.th-live__mode')!.hidden).toBe(false);
    fx.next(live(IDLE));
    await run(3000);
    expect(mountedTerms).toHaveLength(0);
    expect(healthRows()).toEqual([]);
    expect(seen.filter((x) => x.endsWith(':true'))).toEqual([]);
  });

  it('два неузнанных опроса подряд открывают окно; один узнанный его не сворачивает, два подряд — сворачивают', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    fx.next(live(UNKNOWN));
    await run(1000);
    expect(termShown()).toBe(false);
    await run(1000);
    expect(termShown()).toBe(true);
    expect(mountedTerms).toHaveLength(1);
    // Мигнул узнанный кадр (список фоновых агентов пропал и вернулся) — окно на месте.
    fx.next(live(IDLE));
    await run(1000);
    fx.next(live(UNKNOWN));
    await run(1000);
    expect(termShown()).toBe(true);
    expect(mountedTerms).toHaveLength(1);
    expect(mountedTerms[0]!.torn).toBe(false);
    expect(q('.th-chat-term__why')!.textContent).toBe(`${t('chat.term.why')} footer not found`);
    fx.next(live(IDLE));
    await run(1000);
    expect(termShown()).toBe(true);
    await run(1000);
    expect(termShown()).toBe(false);
    expect(mountedTerms[0]!.torn).toBe(true);
  });

  it('меню два опроса подряд открывает окно так же', async () => {
    const fx = fixture(live(IDLE));
    await mount(fx);
    fx.next(live({ kind: 'menu', menu: 'resume' }));
    await run(1000);
    expect(termShown()).toBe(false);
    await run(1000);
    expect(termShown()).toBe(true);
  });

  it('сбой «экран не узнан» пишется один раз на эпизод: ни на каждый опрос, ни на мигание внутри него', async () => {
    const fx = fixture(live(UNKNOWN));
    await mount(fx);
    await run(4000);
    fx.next(live(IDLE));
    await run(1000);
    fx.next(live(UNKNOWN));
    await run(3000);
    fx.next(live({ kind: 'menu', menu: 'resume' }));
    await run(1000);
    fx.next(live(UNKNOWN));
    await run(2000);
    expect(healthRows()[0]!.counts.unknown).toBe(1);
    // Эпизод кончился и начался новый — второй сбой.
    fx.next(live(IDLE));
    await run(2000);
    fx.next(live(UNKNOWN));
    await run(2000);
    expect(healthRows()[0]!.counts.unknown).toBe(2);
  });

  it('закрытое кнопкой окно не возвращается на том же эпизоде, даже если мигнул узнанный кадр', async () => {
    const fx = fixture(live(UNKNOWN));
    await mount(fx);
    await run(1000);
    expect(mountedTerms).toHaveLength(1);
    q<HTMLButtonElement>('.th-chat-term__close')!.click();
    fx.next(live(IDLE));
    await run(1000);
    fx.next(live(UNKNOWN));
    await run(5000);
    expect(mountedTerms).toHaveLength(1);
    expect(termShown()).toBe(false);
  });
});

describe('версия агента', () => {
  it('непроверенная версия — плашка один раз на версию; работа не блокируется', async () => {
    const fx = fixture(live(IDLE, { tested: false, version: '9.9.9' }));
    await mount(fx);
    const notice = q('.th-live__notice')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('9.9.9');
    expect(q<HTMLButtonElement>('.th-live__compact')!.disabled).toBe(false);
    handle!.teardown();
    host.status.replaceChildren();
    await mount(fx); // вторая вкладка на той же версии
    expect(q('.th-live__notice')).toBeNull();
  });

  it('проверенная версия плашки не даёт', async () => {
    await mount(fixture(live(IDLE)));
    expect(q('.th-live__notice')).toBeNull();
  });
});

describe('связь', () => {
  it('нет связи — полоса так и говорит, кнопки неактивны; вернулась — обновилось само', async () => {
    const fx = fixture(live(QUESTION));
    await mount(fx);
    fx.next(new Error('network'));
    await run(1000);
    expect(q('.th-live__state')!.textContent).toContain(t('chat.live.offline'));
    expect(qa('.th-live-q__opt').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    fx.next(live(IDLE));
    await run(1000);
    expect(q('.th-live__state')!.textContent).toContain(t('chat.live.idle'));
    expect(q('.th-live-q')).toBeNull();
  });

  it('сессия без агента (отказ) — ни полосы, ни карточки', async () => {
    await mount(fixture({ ok: false, reason: 'no-agent', detail: '' }));
    expect(q('.th-live__state')?.textContent ?? '').toBe('');
    expect(q('.th-live-q')).toBeNull();
  });
});

describe('для поля ввода', () => {
  it('state() называет последнее состояние, act() шлёт действие и применяет экран из ответа', async () => {
    const fx = fixture(live(IDLE));
    const h = await mount(fx);
    expect(h.state()!.screen.kind).toBe('idle');
    fx.actNext({ ok: true, screen: { kind: 'working' } });
    const res = await h.act({ kind: 'prompt', text: 'привет' });
    expect(res.ok).toBe(true);
    expect(h.state()!.screen.kind).toBe('working');
    const seen: string[] = [];
    h.subscribe((s) => seen.push(s?.screen.kind ?? 'null'));
    fx.next(live(IDLE));
    await run(1000);
    expect(seen).toEqual(['idle']);
  });
});

describe('фоновые агенты и команды', () => {
  const AGENTS = [
    { type: 'general-purpose', task: 'Run the tests', elapsed: 122, tokens: 94_300 },
    { type: 'Explore', task: 'Check the build' },
  ];
  const BG: ScreenState = { ...IDLE, shells: 1, agents: AGENTS };
  const sheet = (): HTMLElement => q('.th-live__sheet')!;
  const rows = (): string[] => qa('.th-live__sheet-row').map((n) => n.textContent ?? '');

  it('после контекста стоят «агенты: N» и «команды: N»; экран без них — пунктов нет', async () => {
    const fx = fixture(live(BG));
    await mount(fx);
    const agents = q('.th-live__bg--agents')!;
    const shells = q('.th-live__bg--shells')!;
    expect(agents.hidden).toBe(false);
    expect(agents.textContent).toBe(t('chat.live.bgAgents', { n: 2 }));
    expect(shells.hidden).toBe(false);
    expect(shells.textContent).toBe(t('chat.live.bgShells', { n: 1 }));
    const order = [...q('.th-live__controls')!.children];
    expect(order.indexOf(agents)).toBeGreaterThan(order.indexOf(q('.th-live__ctx')!));
    expect(order.indexOf(shells)).toBeGreaterThan(order.indexOf(agents));
    expect(q('.th-live__bg-compact')!.hidden).toBe(false);

    fx.next(live(IDLE));
    await run(1000);
    expect(agents.hidden).toBe(true);
    expect(shells.hidden).toBe(true);
    expect(q('.th-live__bg-compact')!.hidden).toBe(true);
  });

  it('по отдельности: только команды — метки агентов нет; только число агентов из подвала — без списка', async () => {
    const fx = fixture(live({ ...IDLE, shells: 3 }));
    await mount(fx);
    expect(q('.th-live__bg--agents')!.hidden).toBe(true);
    expect(q('.th-live__bg--shells')!.textContent).toBe(t('chat.live.bgShells', { n: 3 }));

    fx.next(live({ ...IDLE, agentCount: 2 }));
    await run(1000);
    expect(q('.th-live__bg--shells')!.hidden).toBe(true);
    expect(q('.th-live__bg--agents')!.textContent).toBe(t('chat.live.bgAgents', { n: 2 }));
    q('.th-live__bg--agents')!.click();
    expect(sheet().hidden).toBe(false);
    expect(rows()).toEqual([]);
    expect(sheet().textContent).toContain(t('chat.live.bgNoList'));
  });

  it('нажатие на «агенты» открывает список: тип, задача, время и токены — что есть', async () => {
    const fx = fixture(live(BG));
    await mount(fx);
    expect(sheet().hidden).toBe(true);
    q('.th-live__bg--agents')!.click();
    expect(sheet().hidden).toBe(false);
    expect(q('.th-live__bg--agents')!.getAttribute('aria-expanded')).toBe('true');
    const list = rows();
    expect(list).toHaveLength(2);
    expect(list[0]).toContain('general-purpose');
    expect(list[0]).toContain('Run the tests');
    expect(list[0]).toContain('2m 2s');
    expect(list[0]).toContain(t('chat.live.tokens', { n: '94.3k' }));
    expect(list[1]).toContain('Explore');
    expect(list[1]).toContain('Check the build');
    expect(qa('.th-live__sheet-row')[1]!.querySelector('.th-live__sheet-meta')).toBeNull();
    expect(sheet().textContent).toContain(t('chat.live.bgShells', { n: 1 }));
  });

  it('список обновляется с опросом экрана и закрывается, когда агентов не осталось', async () => {
    const fx = fixture(live(BG));
    await mount(fx);
    q('.th-live__bg--agents')!.click();
    fx.next(live({ ...IDLE, shells: 1, agents: [{ type: 'Explore', task: 'Check the build', elapsed: 61 }] }));
    await run(1000);
    expect(sheet().hidden).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('1m 1s');
    expect(q('.th-live__bg--agents')!.textContent).toBe(t('chat.live.bgAgents', { n: 1 }));

    fx.next(live({ ...IDLE, shells: 1 }));
    await run(1000);
    expect(sheet().hidden).toBe(true);
  });

  it('компактная метка несёт оба числа и открывает тот же лист; закрытие кнопкой и Esc', async () => {
    const fx = fixture(live(BG));
    await mount(fx);
    const compact = q<HTMLButtonElement>('.th-live__bg-compact')!;
    expect(compact.textContent).toContain('2');
    expect(compact.textContent).toContain('1');
    expect(compact.getAttribute('aria-label')).toBe(
      `${t('chat.live.bgAgents', { n: 2 })}, ${t('chat.live.bgShells', { n: 1 })}`,
    );
    compact.click();
    expect(sheet().hidden).toBe(false);
    q('.th-live__sheet-close')!.click();
    expect(sheet().hidden).toBe(true);

    compact.click();
    expect(sheet().hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(sheet().hidden).toBe(true);
    // Лист закрыт — Esc больше не слушается и опрос его сам не открывает.
    await run(1000);
    expect(sheet().hidden).toBe(true);
  });

  it('компактная метка при одних командах открывает лист с их числом, и он не закрывается сам', async () => {
    const fx = fixture(live({ ...IDLE, shells: 2 }));
    await mount(fx);
    q('.th-live__bg-compact')!.click();
    expect(sheet().hidden).toBe(false);
    expect(sheet().textContent).toContain(t('chat.live.bgShells', { n: 2 }));
    await run(1000);
    expect(sheet().hidden).toBe(false);
    fx.next(live(IDLE));
    await run(1000);
    expect(sheet().hidden).toBe(true);
  });

  it('лист живёт в области чата, а не на странице; гость видит числа и список наравне с владельцем', async () => {
    const chat = document.createElement('div');
    chat.className = 'th-chat';
    document.body.append(chat);
    chat.append(host.status, host.question, host.terminal, host.composer);
    const fx = fixture(live(BG), { write: false, files: false });
    await mount(fx);
    expect(sheet().parentElement).toBe(chat);
    // Слот поля ввода остаётся последним в оболочке.
    expect(chat.lastElementChild).toBe(host.composer);
    expect(q('.th-live__bg--agents')!.hidden).toBe(false);
    expect(q('.th-live__bg--shells')!.hidden).toBe(false);
    q('.th-live__bg--agents')!.click();
    expect(rows()).toHaveLength(2);
  });

  it('teardown убирает лист и перестаёт слушать Esc', async () => {
    const fx = fixture(live(BG));
    const h = await mount(fx);
    q('.th-live__bg--agents')!.click();
    h.teardown();
    handle = undefined;
    expect(q('.th-live__sheet')).toBeNull();
    expect(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))).not.toThrow();
  });
});

describe('structured activity remains separate from screen authority', () => {
  it('показывает текущее действие Codex и таймер даже при свежем событии начала хода', async () => {
    const activity = { kind: 'working', source: 'codex-transcript', at: Date.now(), observedAt: Date.now() } as const;
    const frame = (status: string, elapsed: number) => live({ kind: 'working', status, elapsed }, { agent: 'codex', activity });
    const fx = fixture(frame('Preparing two worktrees', 94));
    const h = await mount(fx);
    const state = q('.th-live__state')!;
    expect(state.textContent).toBe('Preparing two worktrees · 1m 34s');
    expect(state.title).toContain('Preparing two worktrees');
    fx.next(frame('Reviewing approval request', 104));
    await h.refresh();
    expect(state.textContent).toBe('Reviewing approval request · 1m 44s');
    fx.next(live(IDLE, { agent: 'codex' }));
    await h.refresh();
    expect(state.textContent).toBe(t('chat.live.idle'));
  });

  it('shows a fresh lifecycle state without enabling controls from it', async () => {
    const fx = fixture(live(IDLE, { activity: { kind: 'working', source: 'codex-transcript', at: Date.now(), observedAt: Date.now() } }));
    await mount(fx);
    expect(q('.th-live__state')!.textContent).toBe(t('chat.live.working'));
    expect(q('.th-live__state')!.title).toContain('codex-transcript');
    expect(q('.th-live__stop')!.hidden).toBe(true);
    expect(handle!.state()!.screen.kind).toBe('idle');
  });
  it('questions retain priority over lifecycle idle', async () => {
    const fx = fixture(live(QUESTION, { activity: { kind: 'idle', source: 'claude-hook', at: Date.now(), observedAt: Date.now() } }));
    await mount(fx);
    expect(q('.th-live__state')!.textContent).toContain(t('chat.live.asking'));
    expect(q('.th-live-q')).not.toBeNull();
    expect(fx.acts).toEqual([]);
  });
  it('old lifecycle metadata falls back to the current screen', async () => {
    const fx = fixture(live(IDLE, { activity: { kind: 'working', source: 'codex-transcript', at: Date.now() - 130000, observedAt: Date.now() } }));
    await mount(fx); expect(q('.th-live__state')!.textContent).toBe(t('chat.live.idle'));
  });
});

describe('resume picker', () => {
  const resume: ScreenState = {
    kind: 'menu', menu: 'resume',
    resume: {
      stamp: 'ab'.repeat(32), query: '', canClear: false, summary: '1 / 2',
      entries: [{ key: '1', label: 'Alpha project', selected: true }, { key: '2', label: 'Beta project', meta: '2 days ago' }],
    },
  };

  it('opens from the /resume response and keeps the explicit terminal available', async () => {
    const fx = fixture(live(IDLE));
    const handle = await mount(fx);
    fx.actNext({ ok: true, screen: resume });
    await handle.act({ kind: 'prompt', text: '/resume' });
    expect(q('.th-resume')?.textContent).toContain('Beta project');
    expect(mountedTerms).toHaveLength(0);
    q<HTMLButtonElement>('.th-live__term-btn')!.click();
    await run();
    expect(mountedTerms).toHaveLength(1);
  });

  it('preserves a focused search across polls and submits only on confirmation', async () => {
    const fx = fixture(live(resume));
    await mount(fx);
    const input = q<HTMLInputElement>('.th-resume input')!;
    expect(input).toBeTruthy();
    input.focus();
    input.value = 'my search';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const fresh = { ...resume, resume: { ...resume.resume!, stamp: 'bc'.repeat(32) } };
    fx.next(live(fresh));
    fx.actNext({ ok: true, screen: { ...fresh, resume: { ...fresh.resume, query: 'my search', canClear: true } } });
    await run(1000);
    expect(q('.th-resume input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('my search');
    expect(fx.acts).toEqual([]);
    q('.th-resume form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await run();
    expect(fx.acts).toEqual([{ kind: 'resume', op: 'search', stamp: 'bc'.repeat(32), query: 'my search' }]);
  });

  it('keeps the separator typed after an applied query during a poll', async () => {
    const searched = { ...resume, resume: { ...resume.resume!, query: 'foo', canClear: true } };
    const fx = fixture(live(searched));
    await mount(fx);
    const input = q<HTMLInputElement>('.th-resume input')!;
    input.focus();
    input.value = 'foo ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await run(1000);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('foo ');
    expect(fx.acts).toEqual([]);
  });

  it.each([
    { label: 'Beta project', meta: '2 days ago', keepFocus: true },
    { label: 'Gamma project', meta: '2 days ago', keepFocus: false },
    { label: 'Beta project', meta: '1 day ago', keepFocus: false },
  ])('restores row focus only for the same conversation ($label, $meta)', async ({ label, meta, keepFocus }) => {
    const fx = fixture(live(resume));
    await mount(fx);
    const row = () => q<HTMLButtonElement>('.th-resume__entry[data-key="2"]')!;
    const before = row();
    before.focus();
    await run(1000);
    expect(document.activeElement).toBe(before);

    fx.next(live({
      ...resume,
      resume: {
        ...resume.resume!,
        stamp: 'bc'.repeat(32),
        entries: [{ key: '1', label: 'Alpha project' }, { key: '2', label, meta, selected: true }],
      },
    }));
    await run(1000);
    expect(row()).not.toBe(before);
    expect(document.activeElement === row()).toBe(keepFocus);
  });

  it('guards against another action and a late poll while selecting a conversation', async () => {
    const fx = fixture(live(resume));
    const handle = await mount(fx);
    let finishPoll: ((result: LiveResult) => void) | undefined;
    let finishAction: ((result: ActResult) => void) | undefined;
    fx.transport.live = () => new Promise((resolve) => { finishPoll = resolve; });
    fx.transport.act = (_session, action) => {
      fx.acts.push(action);
      return new Promise((resolve) => { finishAction = resolve; });
    };

    const poll = handle.refresh();
    expect(finishPoll).toBeDefined();
    const row = q<HTMLButtonElement>('.th-resume__entry')!;
    row.click();
    expect(qa('.th-resume button').every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
    row.click();
    expect(fx.acts).toEqual([{ kind: 'resume', op: 'select', stamp: 'ab'.repeat(32), option: '1' }]);

    finishAction!({ ok: true, screen: IDLE });
    await run();
    finishPoll!(live(resume));
    await poll;
    expect(q('.th-resume')).toBeNull();
    expect(mountedTerms).toHaveLength(0);
  });

  it('keeps the selected conversation state when an older prompt replies late', async () => {
    const fx = fixture(live(resume));
    const handle = await mount(fx);
    let finish: (result: ActResult) => void = () => {};
    fx.transport.act = async (_session, action) => action.kind === 'prompt'
      ? new Promise((resolve) => { finish = resolve; })
      : { ok: true, screen: IDLE };

    const old = handle.act({ kind: 'prompt', text: 'Old prompt' });
    q<HTMLButtonElement>('.th-resume__entry')!.click();
    await run();
    finish({ ok: true, screen: { kind: 'working', queued: 2 } });
    await old;
    expect(handle.state()?.screen).toEqual(IDLE);
  });

  it('keeps a view-only or disconnected picker visible and disables its actions', async () => {
    const viewOnly = fixture(live(resume), { write: false });
    await mount(viewOnly);
    expect(q('.th-resume')?.textContent).toContain('Alpha project');
    expect(qa('.th-resume button').filter((button) => !(button as HTMLButtonElement).disabled)).toHaveLength(0);
    handle!.teardown();

    const offline = fixture(live(resume));
    await mount(offline);
    expect(qa('.th-resume button').filter((button) => !(button as HTMLButtonElement).disabled).length).toBeGreaterThan(0);
    offline.next(new Error('offline'));
    await run(1000);
    expect(q('.th-resume')?.textContent).toContain('Alpha project');
    expect(qa('.th-resume button').filter((button) => !(button as HTMLButtonElement).disabled)).toHaveLength(0);
  });
});

describe('native commands', () => {
  const native: ScreenNative = {
    stamp: 'native-1', id: 'model', command: 'model', title: 'Select model',
    entries: [{ key: '1', label: 'GPT-6', selected: true }, { key: '2', label: 'GPT-6 mini' }],
    controls: [{ id: 'confirm', label: 'Continue' }, { id: 'cancel', label: 'Cancel' }], canMove: true,
  };
  const menu: ScreenState = { kind: 'menu', menu: 'model', native };
  const commands: NativeCommand[] = ['model', 'permissions', 'new', 'fork', 'status', 'usage', 'context', 'tasks', 'rewind', 'mcp'];
  const offered = (screen = IDLE): LiveState => live(screen, { nativeCommands: commands });

  it('sends the entire /btw question and lets the user close the answer from chat', async () => {
    setLang('ru');
    const fx = fixture(offered());
    const handle = await mount(fx);
    const text = '/btw На каком я шаге?';
    const panel: ScreenState = { kind: 'menu', menu: 'btw', native: {
      id: 'btw', command: 'btw', title: text, body: 'На втором шаге.', stamp: 'btw-1',
      entries: [], controls: [{ id: 'close', label: 'Close' }],
    } };
    fx.actNext({ ok: true, screen: panel });
    await handle.act({ kind: 'prompt', text, key: 'btw-question' });
    expect(q('.th-native')?.textContent).toContain('На втором шаге.');
    const close = q<HTMLButtonElement>('[data-control="close"]')!;
    expect(close.textContent).toBe('Закрыть');
    fx.actNext({ ok: true, screen: IDLE });
    close.click();
    await run();
    expect(fx.acts).toEqual([{ kind: 'prompt', text, key: 'btw-question' },
      { kind: 'native', stamp: 'btw-1', op: 'control', control: 'close' }]);
    expect(q('.th-native')).toBeNull();
    expect(mountedTerms).toHaveLength(0);
  });

  it('renders any recognized native card without opening the terminal and keeps unknown menus as fallback', async () => {
    const fx = fixture(offered(menu));
    await mount(fx);
    expect(q('.th-native')?.textContent).toContain('Select model');
    expect(mountedTerms).toHaveLength(0);
    fx.actNext({ ok: true, screen: { ...menu, native: { ...native, stamp: 'effort', id: 'effort', title: 'Select effort' } } });
    q<HTMLButtonElement>('[data-control="confirm"]')!.click();
    await run();
    expect(q('.th-native')?.textContent).toContain('Select effort');
    expect(fx.acts).toEqual([{ kind: 'native', stamp: 'native-1', op: 'control', control: 'confirm' }]);
    fx.next(offered({ kind: 'menu', menu: 'custom' }));
    await run(2000);
    expect(q('.th-native')).toBeNull();
    expect(mountedTerms).toHaveLength(1);
  });

  it('offers only declared commands, gives each launch a distinct bounded key, and uses the model command', async () => {
    const fx = fixture(live(IDLE, { nativeCommands: ['permissions', 'model'] }));
    await mount(fx);
    const launcher = q<HTMLSelectElement>('.th-live__commands')!;
    expect(launcher).not.toBeNull();
    expect([...launcher.options].map((o) => o.value)).toEqual(['', 'permissions', 'model']);
    expect(launcher.options[0]!.textContent).toBe(t('chat.native.commands'));
    launcher.value = 'permissions';
    launcher.dispatchEvent(new Event('change'));
    await run();
    q<HTMLButtonElement>('.th-live__model')!.click();
    await run();
    expect(fx.acts).toEqual([
      { kind: 'command', command: 'permissions', key: expect.any(String) },
      { kind: 'command', command: 'model', key: expect.any(String) },
    ]);
    const keys = fx.acts.map((action) => 'key' in action ? action.key : '');
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((key) => key && key.length <= 128)).toBe(true);
    fx.next(live(IDLE));
    await run(1000);
    expect(launcher.hidden).toBe(true);
  });

  it.each([
    ['codex', '/model', 'model'], ['claude', '/permissions', 'permissions'], ['codex', '/new', 'new'],
    ['claude', '/clear', 'new'], ['codex', '/clear', 'new'], ['codex', '/fork', 'fork'], ['claude', '/branch', 'fork'],
    ['codex', '/status', 'status'], ['claude', '/usage', 'usage'], ['codex', '/context', 'context'],
    ['codex', '/agents', 'tasks'], ['claude', '/tasks', 'tasks'], ['claude', '/rewind', 'rewind'], ['codex', '/mcp', 'mcp'],
  ] as const)('routes the supported exact %s command %s', async (agent, text, command) => {
    const fx = fixture(live(IDLE, { agent, nativeCommands: commands }));
    const liveHandle = await mount(fx);
    await liveHandle.act({ kind: 'prompt', text, key: 'composer-attempt' });
    expect(fx.acts).toEqual([{ kind: 'command', command, key: 'composer-attempt' }]);
  });

  it('leaves command arguments and unsupported or other-agent aliases in the ordinary prompt path', async () => {
    const fx = fixture(live(IDLE, { agent: 'claude', nativeCommands: ['model', 'new'] }));
    const liveHandle = await mount(fx);
    for (const text of ['/model sonnet', '/new', '/permissions']) await liveHandle.act({ kind: 'prompt', text, key: text });
    expect(fx.acts).toEqual(['/model sonnet', '/new', '/permissions'].map((text) => ({ kind: 'prompt', text, key: text })));
  });

  it('ignores a late poll and old prompt ack after native navigation, without allowing a second pending action', async () => {
    const fx = fixture(offered(menu));
    const liveHandle = await mount(fx);
    let finishPoll!: (result: LiveResult) => void;
    let finishAction!: (result: ActResult) => void;
    let finishPrompt!: (result: ActResult) => void;
    fx.transport.live = () => new Promise((resolve) => { finishPoll = resolve; });
    fx.transport.act = (_session, action) => {
      fx.acts.push(action);
      return new Promise((resolve) => { if (action.kind === 'prompt') finishPrompt = resolve; else finishAction = resolve; });
    };
    const oldPrompt = liveHandle.act({ kind: 'prompt', text: 'earlier' });
    const poll = liveHandle.refresh();
    const row = q<HTMLButtonElement>('.th-native__entry')!;
    expect(row).not.toBeNull();
    row.click();
    row.dispatchEvent(new Event('click'));
    await liveHandle.act({ kind: 'native', stamp: 'native-1', op: 'control', control: 'confirm' });
    expect(fx.acts).toHaveLength(2);
    expect(qa('.th-native button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    const newer = { ...menu, native: { ...native, stamp: 'native-2', title: 'Newer menu' } };
    finishAction({ ok: true, screen: newer });
    await run();
    finishPoll(offered(menu));
    await poll;
    finishPrompt({ ok: true, screen: IDLE });
    await oldPrompt;
    expect(liveHandle.state()?.screen.native?.title).toBe('Newer menu');
  });

  it.each(['read-only', 'offline', 'disconnected'] as const)('keeps native cards visible but blocks UI and direct actions when %s', async (mode) => {
    const fx = fixture(offered(menu), mode === 'read-only' ? { write: false } : null);
    const liveHandle = await mount(fx);
    if (mode === 'offline') { fx.next(new Error('offline')); await run(1000); }
    if (mode === 'disconnected') { Object.defineProperty(fx.transport, 'isStreaming', { value: false }); window.dispatchEvent(new Event('offline')); }
    expect(q('.th-native')?.textContent).toContain('Select model');
    expect(qa('.th-native button').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    q<HTMLButtonElement>('.th-native__entry')!.dispatchEvent(new Event('click'));
    await liveHandle.act({ kind: 'native', stamp: 'native-1', op: 'select', option: '1' });
    await liveHandle.act({ kind: 'command', command: 'new', key: 'blocked' });
    expect(fx.acts).toEqual([]);
  });

  it('signals history replacement only on a successful historyChanged response', async () => {
    const fx = fixture(offered());
    const liveHandle = await mount(fx);
    const histories: boolean[] = [];
    liveHandle.subscribe((_state, _changed, historyChanged) => histories.push(historyChanged === true));
    fx.actNext({ ok: true, screen: IDLE });
    await liveHandle.act({ kind: 'command', command: 'model', key: 'model' });
    fx.actNext({ ok: true, screen: IDLE, historyChanged: true });
    await liveHandle.act({ kind: 'command', command: 'new', key: 'new' });
    expect(histories).toEqual([false, true]);
  });

  it('applies a confirmed history change immediately even from the terminal fallback', async () => {
    const fx = fixture(offered({ kind: 'unknown', why: 'unrecognized screen' }));
    const liveHandle = await mount(fx);
    await run(1000);
    expect(liveHandle.state()?.screen.kind).toBe('unknown');
    const histories: boolean[] = [];
    liveHandle.subscribe((_state, _changed, historyChanged) => histories.push(historyChanged === true));
    fx.actNext({ ok: true, screen: IDLE, historyChanged: true });
    await liveHandle.act({ kind: 'prompt', text: '/custom-history-command' });
    expect(liveHandle.state()?.screen.kind).toBe('idle');
    expect(histories).toEqual([true]);
  });

  it('retains a passive report across idle polls and dismisses it locally without resurrecting it', async () => {
    const report: ScreenNative = { stamp: 'report-1', id: 'status', command: 'status', title: 'Account status', body: 'Plan: Pro', entries: [], controls: [], report: true };
    const fx = fixture(offered());
    const liveHandle = await mount(fx);
    fx.actNext({ ok: true, screen: { kind: 'idle', native: report } });
    await liveHandle.act({ kind: 'command', command: 'status', key: 'status' });
    await run(3000);
    expect(q('.th-native')?.textContent).toContain('Plan: Pro');
    q<HTMLButtonElement>('.th-native__dismiss')!.click();
    expect(q('.th-native')).toBeNull();
    fx.next(offered({ kind: 'idle', native: report }));
    await run(1000);
    expect(q('.th-native')).toBeNull();
    expect(fx.acts).toHaveLength(1);
  });

  it('does not retry a failed command on reconnection', async () => {
    const fx = fixture(offered());
    await mount(fx);
    fx.actNext(new Error('disconnected'));
    const launcher = q<HTMLSelectElement>('.th-live__commands')!;
    expect(launcher).not.toBeNull();
    launcher.value = 'new';
    launcher.dispatchEvent(new Event('change'));
    await run();
    window.dispatchEvent(new Event('online'));
    await run(2000);
    expect(fx.acts).toHaveLength(1);
  });
});

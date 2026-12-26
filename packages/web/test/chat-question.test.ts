// @vitest-environment happy-dom
// Вопрос, заданный агентом, остаётся в переписке блоком: текст, варианты с пояснениями и
// данный ответ. Записи собраны руками по форме провода (`FeedEntry.questions`).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { forgetCaps } from '../src/capabilities';
import { mountChat } from '../src/chat';
import { mountFeed } from '../src/feed';
import { setLang, t } from '../src/i18n';
import type { FeedEntry, FeedPage, FeedResult, Transport } from '../src/transport';

function page(entries: FeedEntry[]): FeedPage {
  return { ok: true, agent: 'codex', entries, head: 'h', tail: 'tl', bof: true, eof: true, complete: true, live: false, skipped: 0 };
}

const ASKED: FeedEntry = {
  id: 'q1',
  at: 2,
  kind: 'tool',
  tool: 'request_user_input_async',
  text: 'request_user_input_async Оставить копию `demo` или **удалить**? См. [навык](/root/a/SKILL.md)',
  cursor: '1:20',
  detail: true,
  result: { state: 'done' },
  questions: [
    {
      text: 'Оставить копию `demo` или **удалить**? См. [навык](/root/a/SKILL.md)',
      options: [{ label: 'Оставить' }, { label: 'Удалить рабочую копию', hint: 'Ветка останется' }],
    },
  ],
};
const answered = (answer: string[]): FeedEntry => ({ ...ASKED, questions: [{ ...ASKED.questions![0]!, answer }] });
const SHELL: FeedEntry = { id: 't1', at: 1, kind: 'tool', tool: 'exec', text: 'exec ls', cursor: '1:10' };

let host: HTMLElement;
let answer: () => FeedResult;
const transport = {
  mode: 'lan',
  clientScope: null,
  capabilities: async () => ['feed', 'chat'],
  list: async () => [{ name: 'work', command: 'codex', path: '/root/a', title: '' }],
  dirs: async () => [],
  gradle: async () => null,
  feed: async () => answer(),
  live: async () => ({ ok: false, reason: 'no-agent', detail: '' }),
} as unknown as Transport;

beforeEach(() => {
  localStorage.clear();
  setLang('ru');
  forgetCaps();
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => document.body.replaceChildren());

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
};
const blocks = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.th-feed__entry--question')];

describe('блок вопроса в переписке чата', () => {
  it('значок, текст с оформлением, варианты списком с пояснениями; ответа нет — отметки нет', async () => {
    answer = () => page([SHELL, ASKED]);
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(blocks()).toHaveLength(1);
    const block = blocks()[0]!;
    expect(block.querySelector('.th-q__mark')!.textContent).toBe('?');
    const text = block.querySelector('.th-q__text')!;
    expect(text.querySelector('code')!.textContent).toBe('demo');
    expect(text.querySelector('strong')!.textContent).toBe('удалить');
    // Ссылка markdown на локальный файл — названием, сырой разметки на экране нет.
    expect(text.textContent).toBe('Оставить копию demo или удалить? См. навык');
    const options = [...block.querySelectorAll<HTMLElement>('.th-q__option')];
    expect(options.map((o) => o.querySelector('.th-q__label')!.textContent)).toEqual(['Оставить', 'Удалить рабочую копию']);
    expect(options.map((o) => o.querySelector('.th-q__hint')?.textContent ?? null)).toEqual([null, 'Ветка останется']);
    expect(block.querySelectorAll('.is-chosen')).toHaveLength(0);
    expect(block.querySelector('.th-q__answer')).toBeNull();
    // Имя инструмента и строка действия в блоке не показываются.
    expect(block.textContent).not.toContain('request_user_input_async');
    chat.teardown();
  });

  it('выбранный вариант выделен; свой текст — строкой «ответ: …»', async () => {
    answer = () => page([answered(['Удалить рабочую копию'])]);
    const chat = mountChat(host, 'work', transport);
    await flush();
    const chosen = [...blocks()[0]!.querySelectorAll('.th-q__option.is-chosen')];
    expect(chosen.map((o) => o.querySelector('.th-q__label')!.textContent)).toEqual(['Удалить рабочую копию']);
    expect(blocks()[0]!.querySelector('.th-q__answer')).toBeNull();
    chat.teardown();

    host.replaceChildren();
    answer = () => page([answered(['оставь до пятницы'])]);
    const next = mountChat(host, 'work', transport);
    await flush();
    expect(blocks()[0]!.querySelectorAll('.is-chosen')).toHaveLength(0);
    expect(blocks()[0]!.querySelector('.th-q__answer')!.textContent).toBe(t('feed.question.answer', { text: 'оставь до пятницы' }));
    expect(blocks()[0]!.querySelector('.th-q__answer')!.textContent).toBe('ответ: оставь до пятницы');
    next.teardown();
  });

  it('несколько вопросов одного вызова — все, с заголовками', async () => {
    const two: FeedEntry = {
      ...ASKED,
      questions: [
        { text: 'Что налить?', header: 'Напиток', options: [{ label: 'Чай' }], answer: ['Чай'] },
        { text: 'Сколько?', header: 'Объём' },
      ],
    };
    answer = () => page([two]);
    const chat = mountChat(host, 'work', transport);
    await flush();
    const items = [...blocks()[0]!.querySelectorAll<HTMLElement>('.th-q')];
    expect(items.map((q) => q.querySelector('.th-q__header')!.textContent)).toEqual(['Напиток', 'Объём']);
    expect(items.map((q) => q.querySelector('.th-q__text')!.textContent)).toEqual(['Что налить?', 'Сколько?']);
    chat.teardown();
  });

  it('кнопка «действия» прячет действия, а блок вопроса оставляет', async () => {
    localStorage.setItem('termhub.feedHideActions', '1');
    answer = () => page([SHELL, ASKED]);
    const chat = mountChat(host, 'work', transport);
    await flush();
    const shell = host.querySelector<HTMLElement>('.th-feed__entry--tool')!;
    expect(shell.hidden).toBe(true);
    expect(blocks()[0]!.hidden).toBe(false);
    chat.teardown();
  });
});

describe('вопрос в ленте без чата', () => {
  it('показан текстом целиком, прежней строкой действия', async () => {
    answer = () => page([ASKED]);
    const feed = mountFeed(host, 'work', transport);
    await flush();
    expect(blocks()).toHaveLength(0);
    const row = host.querySelector<HTMLElement>('.th-feed__entry--tool')!;
    expect(row.hidden).toBe(false);
    expect(row.querySelector('.th-feed__toolname')!.textContent).toBe('request_user_input_async');
    expect(row.querySelector('.th-feed__tooltext')!.textContent).toContain('Оставить копию `demo` или **удалить**?');
    feed.teardown();
  });
});

describe('ответ из записи вопроса в переписке', () => {
  const IDLE = { kind: 'working', input: '', pending: true };
  const OPENED = {
    kind: 'question',
    question: {
      stamp: 'st-1',
      title: ASKED.questions![0]!.text,
      options: [
        { key: '1', label: 'Оставить', selected: true },
        { key: '2', label: 'Удалить рабочую копию' },
        { key: '3', label: 'Other', free: true },
      ],
    },
  };
  const liveOf = (screen: unknown): unknown => ({ ok: true, agent: 'codex', tested: true, screen, modes: [], models: [] });
  const withLive = (screen: unknown, acts: unknown[], reply: (a: { kind: string }) => unknown): Transport =>
    ({
      ...transport,
      live: async () => liveOf(screen),
      act: async (_s: string, a: { kind: string }) => {
        acts.push(a);
        return reply(a);
      },
    }) as unknown as Transport;
  const option = (i: number): HTMLElement => blocks()[0]!.querySelectorAll<HTMLElement>('.th-q__option')[i]!;

  const RENDERED = {
    ...OPENED,
    question: { ...OPENED.question, freeText: true, title: 'Оставить копию demo или удалить? См. навык (/root/a/SKILL.md)' },
  };

  it('Codex 0.180: отвечает по оформленному вопросу без показа промежуточной панели даже во время опроса', async () => {
    answer = () => page([structuredClone(ASKED)]);
    const acts: unknown[] = [];
    let finish!: () => void;
    const hold = new Promise(resolve => { finish = () => resolve({ ok: true, screen: { kind: 'working' } }); });
    const chat = mountChat(host, 'work', {
      ...withLive(IDLE, acts, a => a.kind === 'show-question' ? { ok: true, screen: RENDERED } : hold),
      live: async () => liveOf(acts.length ? RENDERED : IDLE),
    } as Transport);
    await flush();
    option(1).click();
    await flush();
    await chat.live.refresh();
    expect(acts).toEqual([{ kind: 'show-question' }, { kind: 'answer', stamp: 'st-1', option: '2' }]);
    expect(host.querySelector('.th-live-q')).toBeNull();
    finish();
    await flush();
    expect(option(1).classList.contains('is-chosen')).toBe(true);
    chat.teardown();
  });

  it('передаёт свой ответ на вопрос с разметкой, переносом и пояснением один раз', async () => {
    const q = structuredClone(ASKED);
    q.questions![0]!.text = 'Какой **вариант** выбрать для `test`?\n\nПодробности ниже.';
    const screen = { ...RENDERED, question: { ...RENDERED.question,
      title: 'Какой вариант выбрать для test?', body: 'Подробности\nниже.' } };
    answer = () => page([q]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(IDLE, acts, a => ({ ok: true, screen: a.kind === 'show-question' ? screen : IDLE })));
    await flush();
    blocks()[0]!.querySelector<HTMLInputElement>('.th-q__input')!.value = 'Мой ответ';
    const send = blocks()[0]!.querySelector<HTMLButtonElement>('.th-q__send')!;
    send.click();
    send.click();
    await flush();
    expect(acts).toEqual([{ kind: 'show-question' }, { kind: 'answer', stamp: 'st-1', text: 'Мой ответ' }]);
    expect(host.querySelector('.th-live-q')).toBeNull();
    chat.teardown();
  });

  it('переносит текст в панель серии и сохраняет его при опросе до подтверждения', async () => {
    const q = structuredClone(ASKED);
    q.questions!.push({ text: 'Второй вопрос?' });
    answer = () => page([q]);
    const acts: unknown[] = [];
    let screen: unknown = IDLE;
    const chat = mountChat(host, 'work', { ...withLive(IDLE, acts, a => {
      screen = a.kind === 'show-question' ? RENDERED : IDLE;
      return { ok: true, screen };
    }), live: async () => liveOf(screen) } as Transport);
    await flush();
    blocks()[0]!.querySelector<HTMLInputElement>('.th-q__input')!.value = 'Другая мысль';
    blocks()[0]!.querySelector<HTMLButtonElement>('.th-q__send')!.click();
    await flush();
    await chat.live.refresh();
    expect(acts).toEqual([{ kind: 'show-question' }]);
    expect(host.querySelector<HTMLInputElement>('.th-live-q__input')?.value).toBe('Другая мысль');
    host.querySelector<HTMLButtonElement>('.th-live-q__send')!.click();
    await flush();
    expect(acts[1]).toEqual({ kind: 'answer', stamp: 'st-1', text: 'Другая мысль' });
    chat.teardown();
  });

  it('подсвечивает выбор в серии и подтверждает его без повторного выбора варианта', async () => {
    const q = structuredClone(ASKED);
    q.questions!.push({ text: 'Второй вопрос?' });
    answer = () => page([q]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(IDLE, acts, a => ({ ok: true, screen: a.kind === 'show-question' ? RENDERED : IDLE })));
    await flush();
    option(1).click();
    await flush();
    expect(acts).toEqual([{ kind: 'show-question' }]);
    expect(host.querySelector<HTMLElement>('.th-live-q__opt.is-pointer')?.dataset.key).toBe('2');
    host.querySelector<HTMLButtonElement>('.th-live-q__submit')!.click();
    await flush();
    expect(acts).toEqual([{ kind: 'show-question' }, { kind: 'answer', stamp: 'st-1', option: '2' }]);
    chat.teardown();
  });

  it('не теряет свой ответ при отказе агента, если тот же вопрос остался на экране', async () => {
    answer = () => page([structuredClone(ASKED)]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', {
      ...withLive(IDLE, acts, a => a.kind === 'show-question' ? { ok: true, screen: RENDERED } : { ok: false, reason: 'stale' }),
      live: async () => liveOf(acts.length ? RENDERED : IDLE),
    } as Transport);
    await flush();
    blocks()[0]!.querySelector<HTMLInputElement>('.th-q__input')!.value = 'Не терять';
    blocks()[0]!.querySelector<HTMLButtonElement>('.th-q__send')!.click();
    await flush();
    expect(acts).toHaveLength(2);
    expect(host.querySelector<HTMLInputElement>('.th-live-q__input')?.value).toBe('Не терять');
    expect(blocks()[0]!.querySelector('.th-q__answer')).toBeNull();
    chat.teardown();
  });

  it('отвечает в синхронной форме с дополнительным пунктом Codex для заметки', async () => {
    answer = () => page([{ ...structuredClone(ASKED), tool: 'request_user_input' }]);
    const form = { ...RENDERED, question: { ...RENDERED.question,
      options: [...RENDERED.question.options.slice(0, 2), { key: '3', label: 'None of the above' }] } };
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(form, acts, () => ({ ok: true, screen: IDLE })));
    await flush();
    option(0).click();
    await flush();
    expect(acts).toEqual([{ kind: 'answer', stamp: 'st-1', option: '1' }]);
    chat.teardown();
  });

  it('не отвечает на другой вопрос с теми же подписями или с изменёнными вариантами', async () => {
    for (const question of [
      { ...RENDERED.question, title: RENDERED.question.title.replace('/root/a/', '/root/b/') },
      { ...RENDERED.question, options: [...RENDERED.question.options].reverse() },
    ]) {
      answer = () => page([structuredClone(ASKED)]);
      const acts: unknown[] = [];
      const other = { kind: 'question', question };
      const chat = mountChat(host, 'work', withLive(IDLE, acts, () => ({ ok: true, screen: other })));
      await flush();
      option(0).click();
      await flush();
      expect(acts).toEqual([{ kind: 'show-question' }]);
      expect(option(0).classList.contains('is-chosen')).toBe(false);
      chat.teardown();
      host.replaceChildren();
    }
  });

  it('вопрос ждёт в очереди Codex: нажатие варианта открывает вопрос и отвечает его клавишей', async () => {
    answer = () => page([structuredClone(ASKED)]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(IDLE, acts, (a) => ({ ok: true, screen: a.kind === 'show-question' ? OPENED : IDLE })));
    await flush();
    expect(option(1).classList.contains('is-pickable')).toBe(true);
    option(1).click();
    await flush();
    expect(acts).toEqual([{ kind: 'show-question' }, { kind: 'answer', stamp: 'st-1', option: '2' }]);
    // Ответ отмечен на месте, варианты больше не кнопки: повторное нажатие ничего не шлёт.
    expect(option(1).classList.contains('is-chosen')).toBe(true);
    expect(blocks()[0]!.querySelectorAll('.is-pickable')).toHaveLength(0);
    option(0).click();
    await flush();
    expect(acts).toHaveLength(2);
    chat.teardown();
  });

  it('вопрос уже показан на экране — отвечает сразу; на экране другой вопрос — клавиш нет', async () => {
    answer = () => page([structuredClone(ASKED)]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(OPENED, acts, () => ({ ok: true, screen: IDLE })));
    await flush();
    option(0).click();
    await flush();
    expect(acts).toEqual([{ kind: 'answer', stamp: 'st-1', option: '1' }]);
    chat.teardown();
    document.body.replaceChildren(host);
    host.replaceChildren();
    const none: unknown[] = [];
    const other = mountChat(host, 'work', withLive({ ...OPENED, question: { ...OPENED.question, title: 'Другой вопрос?' } }, none, () => ({ ok: true, screen: IDLE })));
    await flush();
    option(0).click();
    await flush();
    expect(none).toEqual([]);
    other.teardown();
  });

  it('после закрытия формы обновляет карточку и отправляет выбранный ответ отдельным сообщением, сохраняя черновик', async () => {
    let screen = liveOf(OPENED);
    const acts: { kind: string; text?: string }[] = [];
    answer = () => page([structuredClone(ASKED), { ...SHELL, kind: 'agent', text: 'Работа продолжается.' }]);
    const tr = { ...withLive(OPENED, acts, () => ({ ok: true, screen: { kind: 'working' }, steered: true })),
      live: async () => screen } as Transport;
    const chat = mountChat(host, 'work', tr);
    await flush();
    chat.composer!.setText('Мой черновик');
    screen = liveOf({ kind: 'working', input: '' });
    await chat.live.refresh();
    expect(blocks()[0]!.textContent).toContain(t('chat.question.message'));
    option(1).click();
    await flush();
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ kind: 'prompt' });
    expect(acts[0]!.text).toContain(ASKED.questions![0]!.text);
    expect(acts[0]!.text).toContain('Удалить рабочую копию');
    expect(chat.composer!.text()).toBe('Мой черновик');
    expect(blocks()[0]!.textContent).toContain(t('chat.question.sentMessage'));
    expect(option(1).classList.contains('is-chosen')).toBe(true);
    chat.teardown();
  });

  it('при исчезновении формы между опросами сначала показывает новый способ отправки', async () => {
    let screen = liveOf(OPENED);
    answer = () => page([structuredClone(ASKED)]);
    const acts: unknown[] = [];
    const tr = { ...withLive(OPENED, acts, () => ({ ok: true, screen: IDLE })), live: async () => screen } as Transport;
    const chat = mountChat(host, 'work', tr);
    await flush();
    screen = liveOf({ kind: 'idle' });
    option(0).click();
    await flush();
    expect(acts).toEqual([]);
    expect(blocks()[0]!.textContent).toContain(t('chat.question.message'));
    chat.teardown();
  });

  it('ответ из терминала приходит позже отдельной страницей и закрывает только свою карточку', async () => {
    const free: FeedEntry = { ...ASKED, callId: 'target-call', questions: [{ text: 'Имя?' }] };
    const seen: FeedEntry = { ...free, id: 'q2', callId: 'other-call', questions: [{ text: 'Имя?' }] };
    let replies = false;
    const tr = {
      ...withLive(IDLE, [], () => ({ ok: false, reason: 'stale' })),
      feed: async (_: string, opts: {after?: string; usage?: boolean} = {}) => {
        if (opts.usage) return { ok: false, reason: 'unavailable' };
        if (!opts.after) return page([structuredClone(free), structuredClone(seen)]);
        return { ...page([]), ...(replies ? { questionReplies: [{ file: '1', callId: 'target-call', target: 0, answer: ['demo'] }] } : {}) };
      },
    } as Transport;
    const chat = mountChat(host, 'work', tr);
    await flush();
    const draft = blocks()[1]!.querySelector<HTMLInputElement>('input')!;
    draft.value = 'неотправленный текст';
    replies = true;
    chat.feed.refresh();
    await flush();
    expect(blocks()[0]!.querySelector('.th-q__answer')?.textContent).toContain('demo');
    expect(blocks()[0]!.querySelector('input')).toBeNull();
    expect(blocks()[1]!.querySelector('input')).toBe(draft);
    expect(draft.value).toBe('неотправленный текст');
    chat.teardown();
  });

  it('после перезагрузки узнаёт отправленное сообщение по цитате вопроса', async () => {
    const q = structuredClone(ASKED);
    answer = () => page([q, { ...SHELL, kind: 'human', text: '> ' + q.questions![0]!.text + '\n\nОставить' }]);
    const chat = mountChat(host, 'work', withLive({ kind: 'idle' }, [], () => ({ ok: true, screen: IDLE })));
    await flush();
    expect(option(0).classList.contains('is-chosen')).toBe(true);
    expect(blocks()[0]!.textContent).toContain(t('chat.question.sentMessage'));
    expect(blocks()[0]!.querySelector('[role=button]')).toBeNull();
    chat.teardown();
  });

  it('вопрос с ответом — варианты не кнопки', async () => {
    answer = () => page([answered(['Оставить'])]);
    const chat = mountChat(host, 'work', transport);
    await flush();
    expect(blocks()[0]!.querySelectorAll('.is-pickable')).toHaveLength(0);
    chat.teardown();
  });

  it('вопрос без вариантов: поле в записи открывает ожидающий вопрос и отвечает текстом', async () => {
    const TEXT_Q: FeedEntry = { ...ASKED, questions: [{ text: 'Назови устройство' }] };
    const FIELD = { kind: 'question', question: { stamp: 'st-2', title: 'Назови устройство', options: [], freeText: true, field: '' } };
    answer = () => page([structuredClone(TEXT_Q)]);
    const acts: unknown[] = [];
    const chat = mountChat(host, 'work', withLive(IDLE, acts, (a) => ({ ok: true, screen: a.kind === 'show-question' ? FIELD : IDLE })));
    await flush();
    const input = blocks()[0]!.querySelector<HTMLInputElement>('.th-q__input')!;
    input.value = 'не могу назвать';
    blocks()[0]!.querySelector<HTMLButtonElement>('.th-q__send')!.click();
    await flush();
    expect(acts).toEqual([{ kind: 'show-question' }, { kind: 'answer', stamp: 'st-2', text: 'не могу назвать' }]);
    expect(blocks()[0]!.querySelector('.th-q__input')).toBeNull();
    expect(blocks()[0]!.querySelector('.th-q__answer')!.textContent).toBe(t('feed.question.answer', { text: 'не могу назвать' }));
    chat.teardown();
  });
});

// @vitest-environment happy-dom
import type { SessionInfo } from '@termhub/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setLang, t } from '../src/i18n';
import {
  groupSessions,
  mountSessionTabs,
  pickNeighbor,
  renderSessionTab,
  sessionGroup,
  updateSessionTab,
} from '../src/tabs';
import { observeBells, recordBell } from '../src/bell-seen';
import { activity } from '../src/activity';
import type { Transport } from '../src/transport';

function sessionFixture(name: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return { name, path: `/p/${name}`, command: 'zsh', activityTs: 0, attached: 0, bell: false, title: '', ...overrides };
}

/** Транспорт-заглушка: list() отдаёт очередной снимок, последний — навсегда. */
function stubTransport(snapshots: SessionInfo[][]): { transport: Transport; listCalls: () => number } {
  let calls = 0;
  let last: SessionInfo[] = [];
  const transport = {
    mode: 'lan',
    list: async () => {
      calls += 1;
      if (snapshots.length > 0) last = snapshots.shift()!;
      return last;
    },
    create: async () => {},
    kill: async () => {},
    rename: async () => {},
    dirs: async () => [],
    caffeinate: async () => ({ supported: false, active: false }),
    openTerm: () => ({ write() {}, resize() {}, close() {} }),
    close() {},
  } as unknown as Transport;
  return { transport, listCalls: () => calls };
}

const noop = (): void => {};

describe('renderSessionTab / updateSessionTab', () => {
  beforeEach(() => setLang('ru'));

  it('рендерит имя, подсветку активного и aria-current', () => {
    const tab = renderSessionTab({ name: 'work', bell: false, title: '' }, true, t, noop, noop);
    expect(tab.textContent).toContain('work');
    expect(tab.classList.contains('is-active')).toBe(true);
    expect(tab.querySelector('.th-tab__btn')!.getAttribute('aria-current')).toBe('true');
  });

  it('новый звонок виден и подсвечен на активном и фоновом табе', () => {
    const inactive = renderSessionTab({ name: 'a', bell: true, title: '' }, false, t, noop, noop);
    expect(inactive.querySelector('.th-tab__bell')).not.toBeNull();
    const active = renderSessionTab({ name: 'a', bell: true, title: '' }, true, t, noop, noop);
    expect(active.querySelector('.th-tab__bell')).not.toBeNull();
    expect(active.classList.contains('has-bell')).toBe(true);
  });

  it('клик по имени вызывает onSwitch с именем', () => {
    const onSwitch = vi.fn();
    const tab = renderSessionTab({ name: 'work', bell: false, title: '' }, false, t, onSwitch, noop);
    tab.querySelector<HTMLButtonElement>('.th-tab__btn')!.click();
    expect(onSwitch).toHaveBeenCalledWith('work');
  });

  // Тап по вкладке не должен уводить фокус с textarea xterm: на телефоне это закрывает
  // экранную клавиатуру ещё до того, как новый экран терминала её вернёт.
  it('mousedown по кнопке таба гасится (фокус остаётся в терминале)', () => {
    const tab = renderSessionTab({ name: 'work', bell: false, title: '' }, false, t, noop, noop);
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    tab.querySelector<HTMLButtonElement>('.th-tab__btn')!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('крестик вызывает onKill (и не вызывает onSwitch)', () => {
    const onSwitch = vi.fn();
    const onKill = vi.fn();
    const tab = renderSessionTab({ name: 'work', bell: false, title: '' }, false, t, onSwitch, onKill);
    tab.querySelector<HTMLButtonElement>('.th-tab__close')!.click();
    expect(onKill).toHaveBeenCalledWith('work');
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it('updateSessionTab меняет узел на месте (звонок появляется и исчезает)', () => {
    const tab = renderSessionTab({ name: 'a', bell: false, title: '' }, false, t, noop, noop);
    updateSessionTab(tab, { name: 'a', bell: true, title: '' }, false, t);
    expect(tab.querySelector('.th-tab__bell')).not.toBeNull();
    updateSessionTab(tab, { name: 'a', bell: false, title: '' }, false, t);
    expect(tab.querySelector('.th-tab__bell')).toBeNull();
  });

  it('точка активности рисуется перед именем при showActivity (в т.ч. на активном табе)', () => {
    const tab = renderSessionTab({ name: 'a', bell: false, title: '' }, true, t, noop, noop, true);
    const btn = tab.querySelector<HTMLElement>('.th-tab__btn')!;
    expect(btn.querySelector('.th-tab__activity')).not.toBeNull();
    // точка — первый ребёнок кнопки (перед именем)
    expect(btn.firstElementChild!.classList.contains('th-tab__activity')).toBe(true);
  });

  it('без showActivity точки нет', () => {
    const tab = renderSessionTab({ name: 'a', bell: false, title: '' }, false, t, noop, noop, false);
    expect(tab.querySelector('.th-tab__activity')).toBeNull();
  });

  it('updateSessionTab включает и выключает точку на месте', () => {
    const tab = renderSessionTab({ name: 'a', bell: false, title: '' }, false, t, noop, noop, false);
    updateSessionTab(tab, { name: 'a', bell: false, title: '' }, false, t, true);
    expect(tab.querySelector('.th-tab__activity')).not.toBeNull();
    updateSessionTab(tab, { name: 'a', bell: false, title: '' }, false, t, false);
    expect(tab.querySelector('.th-tab__activity')).toBeNull();
  });

  it('таб: заголовок терминала крупно + tmux-имя второй строкой (индикатор срезан)', () => {
    const tab = renderSessionTab({ name: 'main', bell: false, title: '⠋ Рефакторинг' }, true, t, noop, noop);
    expect(tab.querySelector('.th-tab__name')?.textContent).toBe('Рефакторинг');
    expect(tab.querySelector('.th-tab__sub')?.textContent).toBe('main');
  });

  it('таб: без заголовка (или он совпал с именем) — только tmux-имя, без второй строки', () => {
    const tab = renderSessionTab({ name: 'main', bell: false, title: '' }, false, t, noop, noop);
    expect(tab.querySelector('.th-tab__name')?.textContent).toBe('main');
    expect(tab.querySelector('.th-tab__sub')).toBeNull();
  });

  it('updateSessionTab обновляет заголовок и вторую строку на месте', () => {
    const tab = renderSessionTab({ name: 'main', bell: false, title: '' }, false, t, noop, noop);
    updateSessionTab(tab, { name: 'main', bell: false, title: '⠋ Сборка' }, false, t);
    expect(tab.querySelector('.th-tab__name')?.textContent).toBe('Сборка');
    expect(tab.querySelector('.th-tab__sub')?.textContent).toBe('main');
    updateSessionTab(tab, { name: 'main', bell: false, title: '' }, false, t);
    expect(tab.querySelector('.th-tab__name')?.textContent).toBe('main');
    expect(tab.querySelector('.th-tab__sub')).toBeNull();
  });
});

describe('mountSessionTabs', () => {
  beforeEach(() => {
    setLang('ru');
    vi.useFakeTimers();
    activity.reset();
    observeBells([]);
  });
  afterEach(() => vi.useRealTimers());

  const baseOpts = { current: 'a', onSwitch: noop, onKill: noop, onCreate: noop };

  it('BEL immediately marks current tab and polling does not acknowledge it', async () => {
    const { transport } = stubTransport([[sessionFixture('a')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    recordBell('a');
    expect(tabs.el.querySelector('.th-tab__bell')).not.toBeNull();
    expect(tabs.el.querySelector('.has-bell')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tabs.el.querySelector('.th-tab__bell')).not.toBeNull();
    tabs.el.querySelector<HTMLButtonElement>('.th-tab__btn')!.click();
    expect(tabs.el.querySelector('.th-tab__bell')).toBeNull();
    tabs.teardown();
  });

  it('сообщает очищенный pane_title текущей сессии и обновляет его на месте', async () => {
    const onCurrentTitle = vi.fn();
    const { transport } = stubTransport([
      [sessionFixture('a', { title: '⠋ Исправить копирование' })],
      [sessionFixture('a', { title: '[ ! ] Action Required' })],
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, onCurrentTitle });

    await vi.advanceTimersByTimeAsync(0);
    expect(onCurrentTitle).toHaveBeenLastCalledWith('Исправить копирование');
    await vi.advanceTimersByTimeAsync(3000);
    expect(onCurrentTitle).toHaveBeenLastCalledWith('a');
    tabs.teardown();
  });

  it('показывает работу в фоновой вкладке Codex без спиннера и без изменения activityTs', async () => {
    const idle = sessionFixture('sprut_app9', { command: 'codex', title: 'Проект', attached: 0, activityTs: 100 });
    const running = { ...idle, working: true };
    const { transport } = stubTransport([running, running, running, idle].map(s => [sessionFixture('a'), s]));
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    const tab = [...tabs.el.querySelectorAll('.th-tab')].find(el => el.textContent?.includes('sprut_app9'))!;
    expect(tab.querySelector('.th-tab__activity')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(6000);
    expect(tab.querySelector('.th-tab__activity')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(tab.querySelector('.th-tab__activity')).toBeNull();
    tabs.teardown();
  });

  it('точка активности загорается на табе после роста activityTs', async () => {
    const { transport } = stubTransport([
      [sessionFixture('a', { activityTs: 100 }), sessionFixture('b', { activityTs: 100 })], // baseline
      [sessionFixture('a', { activityTs: 100 }), sessionFixture('b', { activityTs: 500 })], // b вырос
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a' });
    await vi.advanceTimersByTimeAsync(0); // первый refresh — baseline, точек нет
    const bTab1 = [...tabs.el.querySelectorAll('.th-tab')].find(
      (el) => el.querySelector('.th-tab__name')?.textContent === 'b',
    )!;
    expect(bTab1.querySelector('.th-tab__activity')).toBeNull();
    await vi.advanceTimersByTimeAsync(3000); // второй refresh — b вырос → горячо
    const bTab2 = [...tabs.el.querySelectorAll('.th-tab')].find(
      (el) => el.querySelector('.th-tab__name')?.textContent === 'b',
    )!;
    expect(bTab2.querySelector('.th-tab__activity')).not.toBeNull();
    tabs.teardown();
  });

  it('точка активности по брайлевому заголовку; ✳ — без точки', async () => {
    const { transport } = stubTransport([
      [sessionFixture('a', { title: '⠂ Работаю' }), sessionFixture('b', { title: '✳ Жду' })],
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a' });
    await vi.advanceTimersByTimeAsync(0);
    const dot = (name: string) =>
      [...tabs.el.querySelectorAll('.th-tab')]
        .find(
          (el) =>
            el.querySelector('.th-tab__name')?.textContent === name ||
            el.querySelector('.th-tab__sub')?.textContent === name,
        )!
        .querySelector('.th-tab__activity');
    expect(dot('a')).not.toBeNull(); // ⠂ → работает → точка
    expect(dot('b')).toBeNull(); // ✳ → ждёт (managed, не работает) → без точки
    tabs.teardown();
  });

  it('сразу показывает таб текущей сессии, после полла — весь список по порядку', async () => {
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'b' });
    expect(tabs.el.textContent).toContain('b'); // до полла — только текущая
    await vi.advanceTimersByTimeAsync(0); // флаш первого refresh
    const names = [...tabs.el.querySelectorAll('.th-tab__name')].map((n) => n.textContent);
    expect(names).toEqual(['a', 'b']);
    tabs.teardown();
  });

  it('Ctrl+Alt+цифра и Ctrl+Alt+стрелки переключают вкладки, не пуская сочетание дальше', async () => {
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b'), sessionFixture('c')]]);
    const onSwitch = vi.fn();
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'b', onSwitch });
    await vi.advanceTimersByTimeAsync(0);
    const press = (code: string, init: KeyboardEventInit = { ctrlKey: true, altKey: true }): KeyboardEvent => {
      const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...init });
      document.body.dispatchEvent(e);
      return e;
    };
    expect(press('Digit1').defaultPrevented).toBe(true);
    press('Digit9'); // 9 — последняя
    press('ArrowLeft');
    press('ArrowRight');
    press('Digit2'); // текущая: сочетание съедено, перехода нет
    expect(onSwitch.mock.calls.map((c) => c[0])).toEqual(['a', 'c', 'a', 'c']);
    // Без модификаторов и за пределами списка — не наше.
    expect(press('Digit1', {}).defaultPrevented).toBe(false);
    expect(press('Digit7').defaultPrevented).toBe(false);
    tabs.teardown();
    press('Digit1');
    expect(onSwitch).toHaveBeenCalledTimes(4);
  });

  it('очередь ждущих: счётчик без текущей сессии, клик и Ctrl+Alt+↓ ведут к следующей', async () => {
    const list = [sessionFixture('a'), sessionFixture('b'), sessionFixture('c', { bell: true })];
    const { transport } = stubTransport([list]);
    const onSwitch = vi.fn();
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a', onSwitch });
    await vi.advanceTimersByTimeAsync(0);
    const queue = tabs.el.querySelector<HTMLButtonElement>('.th-tabs-queue')!;
    expect(queue.hidden).toBe(false);
    expect(queue.textContent).toBe('🔔 1');
    queue.click();
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'ArrowDown', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    expect(onSwitch.mock.calls.map((c) => c[0])).toEqual(['c', 'c']);
    tabs.teardown();
  });

  it('в обычном режиме меню главной в шапке сессии не строится', async () => {
    const { transport } = stubTransport([[sessionFixture('a')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    expect(tabs.el.querySelector('.th-menu--bar')).toBeNull();
    tabs.teardown();
  });

  it('очередь пуста — счётчика нет', async () => {
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    expect(tabs.el.querySelector<HTMLButtonElement>('.th-tabs-queue')!.hidden).toBe(true);
    tabs.teardown();
  });

  it('Ctrl+Alt+K открывает палитру с сессиями и разделами', async () => {
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b', { title: '✳ Router' })]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    const e = new KeyboardEvent('keydown', { code: 'KeyK', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    const labels = [...document.querySelectorAll('.th-palette__label')].map((n) => n.textContent);
    expect(labels).toContain('Router');
    expect(labels).toContain(t('nav.files'));
    tabs.teardown();
    document.body.replaceChildren();
  });

  it('боковая панель кучкует вкладки по проектам и ставит заголовки групп', async () => {
    expect(sessionGroup('sprut_app2')).toBe('sprut_app');
    expect(sessionGroup('TermHub')).toBe('TermHub');
    expect(sessionGroup('42')).toBe('42');
    expect(groupSessions([{ name: 'a1' }, { name: 'b' }, { name: 'a2' }]).map((s) => s.name)).toEqual(['a1', 'a2', 'b']);

    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q.includes('min-width: 900px') })) as typeof window.matchMedia;
    localStorage.setItem('termhub.sideTabs', '1');
    const { transport } = stubTransport([[sessionFixture('app1'), sessionFixture('zed'), sessionFixture('app2')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'zed' });
    await vi.advanceTimersByTimeAsync(0);
    const strip = tabs.el.querySelector('.th-tabs')!;
    const seq = [...strip.children].map((n) =>
      n.classList.contains('th-group') ? `[${n.textContent}]` : n.querySelector('.th-tab__name')!.textContent,
    );
    expect(seq).toEqual(['[app]', 'app1', 'app2', '[zed]', 'zed']);
    // Общая шапка: слева текущая сессия, справа меню главной в ряд иконок.
    expect(tabs.el.querySelector('.th-tabs-current__name')!.textContent).toBe('zed');
    expect(tabs.el.querySelector('.th-menu--bar .th-menu__row .th-menu__item')).not.toBeNull();
    // Редкое (язык, сведения о подключении) — под «⋯», а не в ряду.
    expect(tabs.el.querySelector('.th-menu--bar .th-menu__pop .th-menu__item')).not.toBeNull();
    tabs.teardown();
    localStorage.removeItem('termhub.sideTabs');
    window.matchMedia = real;
    document.body.replaceChildren();
  });

  it('вкладка получает метку агента по команде панели', async () => {
    const { transport } = stubTransport([[sessionFixture('a', { command: '2.1.317' }), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    const [a, b] = [...tabs.el.querySelectorAll<HTMLElement>('.th-tab')];
    expect(a!.dataset.agent).toBe('claude');
    const mark = a!.querySelector<HTMLElement>('.th-tab__agent')!;
    expect(mark.textContent).toBe('C');
    expect(mark.title).toBe('Claude Code');
    expect(b!.querySelector('.th-tab__agent')).toBeNull();
    expect(b!.dataset.agent).toBeUndefined();
    tabs.teardown();
  });

  it('таб текущей сессии не исчезает, даже когда её нет в списке', async () => {
    const { transport } = stubTransport([[sessionFixture('a')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'gone' });
    await vi.advanceTimersByTimeAsync(0);
    const names = [...tabs.el.querySelectorAll('.th-tab__name')].map((n) => n.textContent);
    expect(names).toEqual(['a', 'gone']);
    tabs.teardown();
  });

  it('исчезнувшая чужая сессия удаляется из полосы', async () => {
    const { transport } = stubTransport([
      [sessionFixture('a'), sessionFixture('b')],
      [sessionFixture('b')],
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'b' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3000); // второй полл
    const names = [...tabs.el.querySelectorAll('.th-tab__name')].map((n) => n.textContent);
    expect(names).toEqual(['b']);
    tabs.teardown();
  });

  it('teardown останавливает поллинг', async () => {
    const { transport, listCalls } = stubTransport([[sessionFixture('a')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    const before = listCalls();
    tabs.teardown();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(listCalls()).toBe(before);
  });

  it('refresh() перечитывает список немедленно (для kill-флоу)', async () => {
    const { transport, listCalls } = stubTransport([[sessionFixture('a')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport });
    await vi.advanceTimersByTimeAsync(0);
    const before = listCalls();
    await tabs.refresh();
    expect(listCalls()).toBe(before + 1);
    tabs.teardown();
  });

  it('стрелка разворачивает панель; «Создать сессию» в панели вызывает onCreate', async () => {
    const onCreate = vi.fn();
    const { transport } = stubTransport([[]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, onCreate });
    const expand = tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!;
    const panel = tabs.el.querySelector<HTMLElement>('.th-spanel')!;
    expand.click();
    expect(panel.classList.contains('is-open')).toBe(true);
    expect(expand.classList.contains('is-open')).toBe(true); // стрелка повёрнута
    tabs.el.querySelector<HTMLButtonElement>('.th-spanel__create')!.click();
    expect(onCreate).toHaveBeenCalled();
    expect(panel.classList.contains('is-open')).toBe(false); // создание закрывает панель
    tabs.teardown();
  });

  // История 11а: нажатие на вкладку уже открытой сессии вид не меняет — экран под полосой
  // (чат, проводник, терминал) остаётся каким был; onSwitch зовётся только для другой сессии.
  it('клик по вкладке текущей сессии onSwitch не зовёт, по другой — зовёт', async () => {
    const onSwitch = vi.fn();
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a', onSwitch });
    await vi.advanceTimersByTimeAsync(0);
    const btn = (name: string): HTMLButtonElement =>
      [...tabs.el.querySelectorAll<HTMLButtonElement>('.th-tabs .th-tab__btn')].find((b) => b.textContent?.includes(name))!;
    btn('a').click();
    expect(onSwitch).not.toHaveBeenCalled();
    btn('b').click();
    expect(onSwitch.mock.calls.map((c) => c[0])).toEqual(['b']);
    tabs.teardown();
  });

  it('клик по карточке текущей сессии в панели только закрывает панель', async () => {
    const onSwitch = vi.fn();
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a', onSwitch });
    await vi.advanceTimersByTimeAsync(0);
    tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!.click();
    tabs.el.querySelector<HTMLElement>('.th-spanel__list .th-card.is-current')!.click();
    expect(onSwitch).not.toHaveBeenCalled();
    expect(tabs.el.querySelector('.th-spanel')!.classList.contains('is-open')).toBe(false);
    tabs.teardown();
  });

  it('клик по строке панели вызывает onSwitch и закрывает панель', async () => {
    const onSwitch = vi.fn();
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a', onSwitch });
    await vi.advanceTimersByTimeAsync(0); // дать поллингу наполнить список
    const expand = tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!;
    expand.click();
    const rows = tabs.el.querySelectorAll<HTMLElement>('.th-spanel__list .th-card');
    const bRow = [...rows].find((r) => r.textContent?.includes('b'))!;
    bRow.click();
    expect(onSwitch).toHaveBeenCalledWith('b');
    expect(tabs.el.querySelector('.th-spanel')!.classList.contains('is-open')).toBe(false);
    tabs.teardown();
  });

  // Панель и дашборд должны показывать ОДНО И ТО ЖЕ: карточку со всеми полями, а не
  // упрощённую строку. Проверяем по признакам карточки дашборда.
  // Переключение вкладки перемонтирует экран терминала. Без кэша полоса схлопывалась
  // до одной текущей вкладки и собиралась заново только после полла — на глаз это
  // выглядело как «все вкладки пропали и вернулись».
  it('при пере-монтировании вкладки видны сразу, до первого полла', async () => {
    const first = stubTransport([[sessionFixture('a'), sessionFixture('b'), sessionFixture('c')]]);
    const t1 = mountSessionTabs({ ...baseOpts, transport: first.transport, current: 'a' });
    await vi.advanceTimersByTimeAsync(0);
    expect(t1.el.querySelectorAll('.th-tab')).toHaveLength(3);
    t1.teardown();

    // Тот же транспорт (как при смене hash), новый монтаж — ДО любого ожидания.
    const t2 = mountSessionTabs({ ...baseOpts, transport: first.transport, current: 'b' });
    expect(t2.el.querySelectorAll('.th-tab')).toHaveLength(3);
    t2.teardown();
  });

  it('чужой транспорт кэш не подхватывает', () => {
    const other = stubTransport([[sessionFixture('x')]]);
    const t = mountSessionTabs({ ...baseOpts, transport: other.transport, current: 'x' });
    expect(t.el.querySelectorAll('.th-tab')).toHaveLength(1); // только текущая
    t.teardown();
  });

  it('панель рисует карточки дашборда: каталог, команда, звонок', async () => {
    const { transport } = stubTransport([
      [sessionFixture('a'), sessionFixture('b', { command: 'claude', bell: true })],
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a' });
    await vi.advanceTimersByTimeAsync(0);
    tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!.click();

    const cards = [...tabs.el.querySelectorAll<HTMLElement>('.th-spanel__list .th-card')];
    const bCard = cards.find((c) => c.textContent?.includes('b'))!;
    expect(bCard.querySelector('.th-card__dir')!.textContent).toContain('b');
    expect(bCard.querySelector('.th-badge')!.textContent).toBe('Claude Code');
    expect(bCard.querySelector('.th-card__bell')).not.toBeNull();
    // Разные проекты — над каждой группой заголовок, как в боковой панели.
    expect([...tabs.el.querySelectorAll('.th-spanel__list > .th-group')].map((g) => g.textContent)).toEqual(['a', 'b']);
    tabs.teardown();
  });

  it('у окна сессий своя шапка, и крестик закрывает его без выбора сессии', async () => {
    const { transport } = stubTransport([[sessionFixture('a'), sessionFixture('b')]]);
    const onSwitch = vi.fn();
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'a', onSwitch });
    await vi.advanceTimersByTimeAsync(0);
    const panel = tabs.el.querySelector<HTMLElement>('.th-spanel')!;
    tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!.click();
    expect(panel.classList.contains('is-open')).toBe(true);
    expect(panel.querySelector('.th-spanel__head .th-spanel__title')!.textContent).toBe(t('term.tabs'));
    // Под шапкой — полоса действий: всё меню главной одним рядом, без «⋯».
    const tools = panel.querySelector('.th-spanel__tools .th-menu--strip')!;
    expect(tools.querySelectorAll('.th-menu__row .th-menu__item').length).toBeGreaterThan(3);
    expect(tools.querySelector('.th-menu__pop')).toBeNull();
    // Действие с собственным окном закрывает окно сессий, сессию при этом не меняя.
    [...tools.querySelectorAll<HTMLButtonElement>('.th-menu__item')].find((b) => b.title === t('termview.title'))!.click();
    expect(panel.classList.contains('is-open')).toBe(false);
    document.querySelector('.th-overlay')?.remove();
    tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!.click();
    expect(panel.querySelectorAll('.th-spanel__tools .th-menu').length).toBe(1); // полоса одна, не копится
    panel.querySelector<HTMLButtonElement>('.th-spanel__head .th-iconbtn')!.click();
    expect(panel.classList.contains('is-open')).toBe(false);
    expect(onSwitch).not.toHaveBeenCalled();
    tabs.teardown();
  });

  it('панель и полоса идут в выбранном порядке (по имени)', async () => {
    localStorage.setItem('termhub.sessionSort', 'name');
    const { transport } = stubTransport([
      [sessionFixture('gamma', { activityTs: 300 }), sessionFixture('alpha', { activityTs: 100 })],
    ]);
    const tabs = mountSessionTabs({ ...baseOpts, transport, current: 'alpha' });
    await vi.advanceTimersByTimeAsync(0);
    tabs.el.querySelector<HTMLButtonElement>('.th-tabs-expand')!.click();

    const names = [...tabs.el.querySelectorAll<HTMLElement>('.th-spanel__list .th-card__name')].map(
      (n) => n.textContent,
    );
    expect(names).toEqual(['alpha', 'gamma']); // по активности было бы gamma первой
    tabs.teardown();
    localStorage.clear();
  });
});

describe('pickNeighbor', () => {
  it('сосед слева при закрытии среднего или последнего таба', () => {
    expect(pickNeighbor(['a', 'b', 'c'], 'b')).toBe('a');
    expect(pickNeighbor(['a', 'b', 'c'], 'c')).toBe('b');
  });

  it('при закрытии самого левого — новый первый (сосед справа)', () => {
    expect(pickNeighbor(['a', 'b', 'c'], 'a')).toBe('b');
  });

  it('единственная (или пустой список) → null (уходим на дашборд)', () => {
    expect(pickNeighbor(['a'], 'a')).toBeNull();
    expect(pickNeighbor([], 'a')).toBeNull();
  });

  it('имя не в списке → первый оставшийся', () => {
    expect(pickNeighbor(['a', 'b'], 'gone')).toBe('a');
  });
});

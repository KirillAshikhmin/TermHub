// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatVisualizations } from '../src/chat-visualizations';
import { setLang } from '../src/i18n';
import type { FileContent, Transport } from '../src/transport';
import type { Window as HappyWindow } from 'happy-dom';

let host: HTMLElement;
let manager: ReturnType<typeof createChatVisualizations>;
const content: FileContent = { kind: 'text', data: '<button>Выбрать комнату</button><script>window.test = 1</script>', size: 80, mime: 'text/plain', truncated: false };
const flush = async () => { for (let n = 0; n < 6; n++) await new Promise((r) => setTimeout(r, 0)); };
function setup(read = vi.fn(async () => content), scope: unknown = null) {
  const transport = { clientScope: scope, dirs: async () => [{ root: '/projects' }], fileRead: read } as unknown as Transport;
  manager = createChatVisualizations(host, transport);
  const box = manager.render({ path: '/projects/мой макет.html', mode: 'wide' });
  host.append(box);
  return { box, read };
}
beforeEach(() => {
  localStorage.clear();
  setLang('ru');
  document.body.replaceChildren();
  host = document.createElement('main');
  document.body.append(host);
  vi.stubGlobal('IntersectionObserver', undefined);
  // В DOM-тесте iframe получает пустой ответ; настоящий runtime/CSP проверяет Chromium.
  const settings = (window as unknown as HappyWindow).happyDOM.settings;
  settings.enableIframePageLoading = true;
  settings.fetch.interceptor = { beforeAsyncRequest: async ({ window: child }) => new child.Response('') };
});
afterEach(() => {
  manager?.teardown();
  (window as unknown as HappyWindow).happyDOM.settings.enableIframePageLoading = false;
  (window as unknown as HappyWindow).happyDOM.settings.fetch.interceptor = null;
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('визуализация в чате', () => {
  it('puts secondary controls in a keyboard-dismissable menu without reloading on expand',async()=>{
    const {box,read}=setup();await flush();
    const more=box.querySelector<HTMLButtonElement>('[data-action=more]')!;
    expect(more).not.toBeNull();
    expect(box.dataset.resultKey).toBe('path:/projects/мой макет.html');
    const menu=box.querySelector<HTMLElement>('.th-visualization__menu')!;
    expect(menu.hidden).toBe(true);more.click();expect(menu.hidden).toBe(false);
    menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    expect(menu.hidden).toBe(true);expect(document.activeElement).toBe(more);
    box.querySelector<HTMLButtonElement>('[data-action=expand]')!.click();
    expect(box.classList.contains('is-expanded')).toBe(true);expect(read).toHaveBeenCalledTimes(1);
    more.click();document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));expect(menu.hidden).toBe(true);
    more.click();box.querySelector<HTMLButtonElement>('[data-action=reload]')!.click();await flush();
    expect(menu.hidden).toBe(true);expect(read).toHaveBeenCalledTimes(2);
  });
  it('restores scoped state and requires parent confirmation before follow-up', async () => {
    const send = vi.fn(async () => true);
    const transport = {mode:'lan',storageKey:'test-client',dirs:async()=>[{root:'/projects'}],fileRead:async()=>content} as unknown as Transport;
    manager = createChatVisualizations(host,transport,{session:'a',onFollowUp:send});
    const box=manager.render({path:'/projects/a.html',mode:'normal'});host.append(box);await flush();
    const frame=box.querySelector('iframe')!, child={postMessage:vi.fn()} as unknown as Window;
    Object.defineProperty(frame,'contentWindow',{value:child});
    const emit=(data:unknown,source:Window=child)=>window.dispatchEvent(new MessageEvent('message',{source,data}));
    emit({type:'termhub:visualization:ready'});
    const render=vi.mocked(child.postMessage).mock.calls[0]![0];
    emit({type:'termhub:visualization:state',generation:render.generation,id:'s1',state:{modelContent:{choice:'A'},privateContent:{secret:'hidden'}}});
    expect(manager.context()).toContain('choice');expect(manager.context()).not.toContain('hidden');expect(send).not.toHaveBeenCalled();
    emit({type:'termhub:visualization:followup',generation:render.generation,id:'bad',prompt:'Forged'},window);expect(host.querySelector('dialog')).toBeNull();
    emit({type:'termhub:visualization:followup',generation:render.generation,id:'f1',prompt:'Apply A'});
    expect(send).not.toHaveBeenCalled();expect(host.querySelector('dialog')?.textContent).toContain('Виджет предлагает');
    host.querySelector<HTMLButtonElement>('[data-action=confirm-followup]')!.click();await flush();expect(send).toHaveBeenCalledWith('Apply A');
    manager.teardown();host.replaceChildren();manager=createChatVisualizations(host,transport,{session:'a'});
    host.append(manager.render({path:'/projects/a.html',mode:'normal'}));await flush();expect(manager.context()).toContain('choice');
  });
  it('читает полный путь через проводник и держит HTML вне DOM чата', async () => {
    const { box, read } = setup();
    await flush();
    expect(read).toHaveBeenCalledWith('/projects', 'мой макет.html');
    expect(host.querySelector('script')).toBeNull();
    const frame = box.querySelector('iframe')!;
    expect(frame).not.toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.getAttribute('src')).toContain('visualization.html');
    expect(frame.style.pointerEvents).toBe('none');
    expect(frame.title).toContain('мой макет.html');
    expect(box.dataset.mode).toBe('wide');
  });

  it('без права files не читает файл и объясняет отсутствие визуализации', async () => {
    const { box, read } = setup(undefined, { files: false });
    await flush();
    expect(read).not.toHaveBeenCalled();
    expect(box.querySelector('iframe')).toBeNull();
    expect(box.textContent).toContain('Нет доступа к файлам');
  });

  it('ошибка не скрывает файл: кнопка повторяет загрузку после исправления', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('not found')).mockResolvedValue(content);
    const { box } = setup(read);
    await flush();
    expect(box.textContent).toContain('Не удалось загрузить');
    box.querySelector<HTMLButtonElement>('[data-action="reload"]')!.click();
    await flush();
    expect(box.querySelector('iframe')).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('обрезанный HTML не исполняется', async () => {
    const { box } = setup(vi.fn(async () => ({ ...content, truncated: true })));
    await flush();
    expect(box.querySelector('iframe')).toBeNull();
    expect(box.textContent).toContain('Не удалось загрузить');
  });

  it('принимает размер только от своего iframe и ограничивает его', async () => {
    const { box } = setup();
    await flush();
    const frame = box.querySelector('iframe')!;
    const child = {} as Window;
    Object.defineProperty(frame, 'contentWindow', { value: child });
    const message = (source: Window | null, height: number) => window.dispatchEvent(new MessageEvent('message', {
      source, data: { type: 'termhub:visualization:size', height },
    }));
    message(window, 900);
    expect(frame.style.height).not.toBe('900px');
    message(frame.contentWindow, 900);
    expect(frame.style.height).toBe('900px');
    expect(frame.style.pointerEvents).toBe('');
    message(frame.contentWindow, 1e9);
    expect(parseInt(frame.style.height)).toBeLessThanOrEqual(6000);
    message(frame.contentWindow, NaN);
    expect(frame.style.height).not.toContain('NaN');
  });

  it('после teardown позднее чтение не создаёт iframe', async () => {
    let resolve!: (c: FileContent) => void;
    const { box } = setup(vi.fn(() => new Promise<FileContent>((r) => { resolve = r; })));
    await flush();
    manager.teardown();
    resolve(content);
    await flush();
    expect(box.querySelector('iframe')).toBeNull();
  });
});

import { t, getLang } from './i18n';
import runtime from '../public/visualization-runtime.js?raw';
import styles from '../public/visualization-ui.css?raw';
import { createWidgetState, normalizeWidgetState } from './widget-state';
import { filePathParts } from './termlinks';
import { currentTheme } from './theme';
import type { Transport } from './transport';
import type { VisualizationRef } from './visualization-marker';

interface Item {
  box: HTMLElement;
  status: HTMLElement;
  ref: VisualizationRef;
  frame: HTMLIFrameElement | null;
  html: string;
  generation: number;
  sent: boolean;
  failed: boolean;
  timer: number;
  stateAt?: number;
  followAt?: number;
}
interface VisualizationOptions {
  session?: string;
  onState?: () => void;
  prepareFollowUp?: (prompt: string) => string;
  onFollowUp?: (prompt: string) => Promise<boolean>;
}

/** HTML никогда не вставляется в DOM приложения: его получает отдельная sandbox-страница.
 * Права на чтение и realpath проверяет существующий файловый транспорт. */
export function createChatVisualizations(host: HTMLElement, transport: Transport, opts: VisualizationOptions = {}) {
  const allowed = !transport.clientScope || transport.clientScope.files;
  const items = new Set<Item>();
  const states = createWidgetState(`${location.origin}:${transport.storageKey ?? transport.mode}`,opts.session ?? '');
  let pending: {item: Item; close: () => void} | null = null;
  let disposed = false;
  let roots: Promise<string[]> | null = null;
  let openMenu: { box: HTMLElement; menu: HTMLElement; button: HTMLButtonElement } | null = null;
  const closeMenu = (focus = false): void => {
    if (!openMenu) return;
    const {menu,button}=openMenu;openMenu=null;menu.hidden=true;button.setAttribute('aria-expanded','false');
    if(focus) button.focus();
  };
  const outsideMenu = (event: Event): void => {
    if(openMenu && event.target instanceof Node && !openMenu.box.contains(event.target)) closeMenu();
  };
  document.addEventListener('pointerdown',outsideMenu);

  const removeFrame = (item: Item): void => {
    window.clearTimeout(item.timer);
    item.frame?.remove();
    item.frame = null;
    item.sent = false;
  };
  const forget = (item: Item): void => {
    if(openMenu && item.box.contains(openMenu.box)) closeMenu();
    if (pending?.item === item) pending.close();
    item.generation++;
    observer?.unobserve(item.box);
    removeFrame(item);
    items.delete(item);
  };
  const prune = (): void => {
    for (const item of items) if (!host.contains(item.box)) forget(item);
  };

  const fail = (item: Item): void => {
    removeFrame(item);
    item.failed = true;
    item.status.hidden = false;
    item.status.textContent = t('chat.visualization.failed');
  };
  const load = async (item: Item): Promise<void> => {
    if (disposed || !items.has(item) || !allowed) return;
    if (pending?.item === item) pending.close();
    const generation = ++item.generation;
    removeFrame(item);
    item.failed = false;
    item.status.hidden = false;
    item.status.textContent = t('chat.visualization.loading');
    try {
      roots ??= transport.dirs().then((groups) => groups.map((g) => g.root)).catch((error: unknown) => {
        roots = null;
        throw error;
      });
      const path = filePathParts(item.ref.path, await roots);
      if (!path) throw new Error('unavailable');
      const content = await transport.fileRead(path.root, path.rel);
      if (disposed || !items.has(item) || item.generation !== generation) return;
      if (content.kind !== 'text' || content.truncated || !content.data.trim() || content.data.length > 1_048_576) {
        throw new Error('unavailable');
      }
      item.html = content.data;
      const frame = document.createElement('iframe');
      frame.className = 'th-visualization__frame';
      frame.title = `${t('chat.visualization.title')}: ${item.ref.path.split('/').pop()}`;
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      // До первого замера макет ещё меняет высоту: ранний клик может попасть мимо кнопки.
      frame.style.pointerEvents = 'none';
      frame.style.opacity = '0.5';
      // Отдельный HTTP-ответ: srcdoc/blob наследуют CSP приложения и блокируют inline JS.
      frame.src = './visualization.html?v=2';
      item.frame = frame;
      item.box.append(frame);
      item.timer = window.setTimeout(() => fail(item), 15_000);
    } catch {
      if (!disposed && items.has(item) && item.generation === generation) fail(item);
    }
  };

  const message = (event: MessageEvent): void => {
    if (disposed || !event.source || !event.data || typeof event.data !== 'object') return;
    const item = [...items].find((it) => it.frame?.contentWindow === event.source);
    if (!item || !host.contains(item.box)) return;
    const data = event.data as { type?: unknown; height?: unknown; state?: unknown; id?: unknown; generation?: unknown; prompt?: unknown; title?: unknown };
    if (data.generation !== undefined && data.generation !== item.generation) return;
    const reply = (ok: boolean, result?: unknown, code='invalid') => {
      if (typeof data.id !== 'string' || data.id.length > 128 || !item.frame) return;
      item.frame.contentWindow?.postMessage({type:'termhub:visualization:result',generation:item.generation,id:data.id,ok,
        ...(ok ? {result} : {error:{code,message:typeof result==='string'?result:code}})},'*');
    };
    if (data.type === 'termhub:visualization:ready' && !item.sent) {
      item.sent = true;
      item.frame!.contentWindow!.postMessage({
        type: 'termhub:visualization:render', html: item.html,
        theme: currentTheme(), state: states.get(item.ref.path), generation: item.generation,
        runtime, styles, language: getLang(), statePersistence: 'local',
      }, '*');
    } else if (data.type === 'termhub:visualization:size' && typeof data.height === 'number' && Number.isFinite(data.height)) {
      window.clearTimeout(item.timer);
      item.status.hidden = true;
      item.frame!.style.height = `${Math.max(120, Math.min(6000, Math.ceil(data.height)))}px`;
      item.frame!.style.pointerEvents = '';
      item.frame!.style.opacity = '';
    } else if (data.type === 'termhub:visualization:state') {
      if (!item.sent || data.generation !== item.generation || typeof data.id !== 'string') return;
      try {
        if(Date.now()-(item.stateAt??0)<40) {reply(false,'rate-limit','rate-limit');return;}
        item.stateAt=Date.now();
        const state=normalizeWidgetState(data.state), persisted=states.set(item.ref.path,state);
        reply(persisted,persisted?{persisted}:t('rich.stateMemory'),'persistence_failed');
        item.status.textContent=persisted?'':t('rich.stateMemory');item.status.hidden=persisted;
        for(const other of items)if(other!==item&&other.ref.path===item.ref.path)other.frame?.contentWindow?.postMessage({type:'termhub:visualization:state',state,generation:other.generation},'*');
        opts.onState?.();
      } catch { reply(false,t('rich.stateFailed'),'invalid-state'); }
    } else if(data.type==='termhub:visualization:followup') {
      if(!item.sent||data.generation!==item.generation||typeof data.id!=='string'||data.id.length>128)return;
      if(!opts.onFollowUp||(transport.clientScope&&!transport.clientScope.write)){reply(false,t('rich.denied'),'denied');return;}
      if(pending||Date.now()-(item.followAt??0)<1000){reply(false,t('rich.busy'),'busy');return;}
      if(typeof data.prompt!=='string'||!data.prompt.trim()||new TextEncoder().encode(data.prompt).length>16384||
         (data.title!==undefined&&(typeof data.title!=='string'||data.title.length>250))){reply(false,'invalid-prompt');return;}
      item.followAt=Date.now();
      let prompt:string;
      try { prompt=opts.prepareFollowUp?.(data.prompt)??data.prompt; }catch{reply(false,t('rich.contextLimit'),'too-large');return;}
      const generation=item.generation, dialog=document.createElement('dialog');dialog.className='th-widget-confirm';
      const title=document.createElement('h3');title.textContent=t('rich.followUp');
      const from=document.createElement('p');from.textContent=[item.ref.path,data.title].filter(Boolean).join('\n');
      const text=document.createElement('textarea');text.readOnly=true;text.value=prompt;text.setAttribute('aria-label',t('rich.followUp'));text.rows=8;
      const cancel=document.createElement('button');cancel.type='button';cancel.textContent=t('common.cancel');
      const send=document.createElement('button');send.type='button';send.textContent=t('rich.send');send.dataset.action='confirm-followup';
      let settled=false;
      let expires=0;
      const close=(confirmed=false)=>{
        if(settled)return;settled=true;window.clearTimeout(expires);pending=null;dialog.remove();if(!confirmed)reply(false,t('rich.followupCancelled'),'cancelled');
      };
      expires=window.setTimeout(()=>close(),110_000);
      pending={item,close};cancel.onclick=()=>close();dialog.oncancel=(e)=>{e.preventDefault();close();};
      send.onclick=()=>{
        if(disposed||item.generation!==generation||!host.contains(item.box)||(transport.clientScope&&!transport.clientScope.write)){close();return;}
        close(true);
        void opts.onFollowUp!(prompt).then((ok)=>reply(ok,ok?{}:t('rich.busy'),ok?'':'not-sent'),()=>reply(false,t('rich.busy'),'not-sent'));
      };
      dialog.append(title,from,text,cancel,send);host.append(dialog);
      if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');cancel.focus();
    }
  };
  window.addEventListener('message', message);
  const themeObserver = new MutationObserver(() => {
    for (const item of items) if (item.sent) item.frame?.contentWindow?.postMessage({
      type: 'termhub:visualization:theme', theme: currentTheme(), generation:item.generation,
    }, '*');
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const hostObserver = new MutationObserver(prune);
  hostObserver.observe(host, { childList: true, subtree: true });
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const item = [...items].find((it) => it.box === entry.target);
      observer?.unobserve(entry.target);
      if (item) void load(item);
    }
  }, { rootMargin: '200px' }) : null;

  return {
    render(ref: VisualizationRef): HTMLElement {
      // span допустим внутри markdown-абзаца; CSS задаёт блочную раскладку.
      const box = document.createElement('span');
      box.className = 'th-visualization';
      box.dataset.mode = ref.mode;
      box.dataset.resultKey = `path:${ref.path}`;
      box.tabIndex = -1;
      const head = document.createElement('span');
      head.className = 'th-visualization__head';
      const title = document.createElement('span');
      title.className = 'th-visualization__title';
      title.textContent = ref.path.split('/').pop() ?? t('chat.visualization.title');
      title.title = ref.path;
      head.append(title);
      const status = document.createElement('span');
      status.className = 'th-visualization__status';
      status.setAttribute('role', 'status');
      status.textContent = t(allowed ? 'chat.visualization.loading' : 'chat.visualization.denied');
      box.append(head, status);
      const item: Item = { box, status, ref, frame: null, html: '', generation: 0, sent: false, failed: false, timer: 0 };
      if (!allowed || disposed) return box;
      const expand = document.createElement('button');
      expand.type = 'button';
      expand.dataset.action='expand';
      expand.textContent = t('chat.visualization.expand');
      expand.setAttribute('aria-expanded', 'false');
      expand.addEventListener('click', () => {
        const expanded = box.classList.toggle('is-expanded');
        expand.setAttribute('aria-expanded', String(expanded));
        expand.textContent = t(expanded ? 'chat.visualization.collapse' : 'chat.visualization.expand');
      });
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.dataset.action = 'reload';
      reload.textContent = t('chat.visualization.reload');
      reload.addEventListener('click', () => { closeMenu(true); observer?.unobserve(box); void load(item); });
      const reset=document.createElement('button');reset.type='button';reset.textContent=t('rich.reset');
      reset.onclick=()=>{
        closeMenu(true);
        states.clear(ref.path);
        for(const other of items)if(other.ref.path===ref.path)other.frame?.contentWindow?.postMessage({type:'termhub:visualization:state',state:null,generation:other.generation},'*');
        opts.onState?.();
      };
      const controls=document.createElement('span');controls.className='th-visualization__controls';
      const more=document.createElement('button');more.type='button';more.dataset.action='more';more.textContent='⋯';
      more.setAttribute('aria-label',t('chat.visualization.more'));more.setAttribute('aria-expanded','false');
      const menu=document.createElement('span');menu.className='th-visualization__menu';menu.hidden=true;
      menu.append(reload,reset);controls.append(more,menu);
      more.onclick=()=>{
        const shown=openMenu?.menu===menu;closeMenu();
        if(!shown){openMenu={box:controls,menu,button:more};menu.hidden=false;more.setAttribute('aria-expanded','true');reload.focus();}
      };
      controls.onkeydown=(event)=>{
        if(menu.hidden)return;
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeMenu(true);}
        else if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();(document.activeElement===reload?reset:reload).focus();}
      };
      controls.addEventListener('focusout',()=>queueMicrotask(()=>{if(openMenu?.menu===menu&&!controls.contains(document.activeElement))closeMenu();}));
      head.append(expand, controls);
      items.add(item);
      if (observer) observer.observe(box);
      else void load(item);
      queueMicrotask(prune);
      return box;
    },
    context(): string { return states.context([...items].filter((item)=>host.contains(item.box)).map((item)=>item.ref.path)); },
    retry(): void {
      for (const item of items) if (item.failed && host.contains(item.box)) void load(item);
    },
    teardown(): void {
      disposed = true;
      closeMenu();document.removeEventListener('pointerdown',outsideMenu);
      pending?.close();
      observer?.disconnect();
      hostObserver.disconnect();
      themeObserver.disconnect();
      window.removeEventListener('message', message);
      for (const item of items) forget(item);
      roots = null;
    },
  };
}

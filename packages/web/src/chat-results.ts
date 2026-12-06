import type { FeedEntry, Transport } from './transport';
import type { RichAsset } from '@termhub/protocol/rich';
import { renderRichMarkdown, localResource } from './rich-markdown';
import { renderVisualizationMarkers } from './visualization-marker';
import { renderMarkdown } from './markdown';
import { imagePathsIn } from './chat-images';
import { t } from './i18n';
import { appendChatTime } from './chat-time';
import './chat-results.css';

export interface ChatResult {
  key: string;
  name: string;
  kind: 'visualization' | 'image' | 'audio' | 'video' | 'file';
  cursor: string;
  at: number;
  path?: string;
  size?: number;
}

const fileName = (path: string): string => path.split('/').pop()?.split(/[?#]/)[0] || path;
const fileKind = (path: string): ChatResult['kind'] => /\.(png|jpe?g|gif|svg|webp|avif)$/i.test(path) ? 'image' : 'file';

/** Используем те же разборщики, что и сообщения: примеры внутри кода не становятся результатами. */
export function collectChatResults(entries: FeedEntry[]): ChatResult[] {
  const found = new Map<string, ChatResult>();
  for (const entry of entries) {
    if (!entry.cursor) continue;
    const put = (item: Omit<ChatResult, 'cursor' | 'at'>): void => {
      const old = found.get(item.key);
      if (!old || entry.at >= old.at) found.set(item.key, { ...old, ...item, cursor: entry.cursor!, at: entry.at,
        ...(old?.kind === 'visualization' ? {kind: 'visualization'} : {}) });
    };
    const asset = (value: RichAsset): void => {
      const key = value.path ? `path:${value.path}` : value.url ? `url:${value.url}` : value.ref ? `asset:${value.ref.cursor}:${value.ref.index}` : '';
      if (key) put({key, name: value.name || fileName(value.path || value.url || '') || t(`rich.${value.kind}`),
        kind: value.kind === 'resource' ? fileKind(value.path || value.name || '') : value.kind, path: value.path, size: value.size});
    };
    entry.assets?.forEach(asset);
    if (entry.kind === 'agent' && /visualize|:codex-file-citation\{|\]\(/.test(entry.text)) {
      const node = () => document.createElement('span');
      const frag = renderVisualizationMarkers(entry.text, (text) => renderRichMarkdown(text,
        (body) => renderMarkdown(body, {localLinks: true}), (ref) => {
          if (ref.kind === 'file') asset({kind: 'resource', path: ref.path});
          else if (ref.kind === 'media') asset({kind: 'image', ...(localResource(ref.uri) ? {path: ref.uri} : {url: ref.uri}), name: ref.label || fileName(ref.uri)});
          return node();
        }), (ref) => {put({key: `path:${ref.path}`, path: ref.path, name: fileName(ref.path), kind: 'visualization'}); return node();});
      for (const link of frag.querySelectorAll<HTMLElement>('[data-path]')) {
        const path = link.dataset.path!;
        if (/\.[\w-]{1,12}$/.test(path) && localResource(path)) asset({kind: 'resource', path});
      }
    }
    if (entry.kind === 'human') for (const path of imagePathsIn(entry.text)) asset({kind: 'image', path});
    else if (entry.kind === 'agent' && imagePathsIn(entry.text).length) {
      const prose=renderMarkdown(entry.text);
      prose.querySelectorAll('pre').forEach(block=>block.remove());
      for(const path of imagePathsIn([...prose.childNodes].map(node=>node.textContent).join('\n')))asset({kind:'image',path});
    }
  }
  return [...found.values()].sort((a,b) => b.at - a.at);
}

export function mountChatResults(host: HTMLElement, session: string, transport: Transport,
  opts: { jumpTo(cursor: string): Promise<void> }) {
  const button = document.createElement('button'); button.type='button'; button.className='th-chat-results__toggle';
  button.setAttribute('aria-expanded','false');
  const panel=document.createElement('dialog');panel.className='th-chat-results';panel.setAttribute('aria-label',t('results.title'));
  const header=document.createElement('header'),title=document.createElement('strong');title.textContent=t('results.title');
  const close=document.createElement('button');close.type='button';close.dataset.action='close-results';close.textContent='×';close.setAttribute('aria-label',t('results.close'));
  header.append(title,close);
  const search=document.createElement('input');search.type='search';search.placeholder=t('results.search');search.setAttribute('aria-label',t('results.search'));
  const list=document.createElement('div');list.className='th-chat-results__list';
  const status=document.createElement('p');status.className='th-chat-results__status';status.setAttribute('role','status');
  const scan=document.createElement('button');scan.type='button';scan.className='th-btn';scan.dataset.action='scan-results';
  const footer=document.createElement('footer');footer.append(status,scan);panel.append(header,search,list,footer);host.prepend(panel);
  const mobile=window.matchMedia('(max-width: 999px)');
  const results=new Map<string,ChatResult>(), seen=new Set<string>();
  let disposed=false, opened=false, running=false, generation=0, all=false, incomplete=false, pages=0;
  let before:string|undefined, message='';
  let paintedList='';

  const merge = (entries: FeedEntry[],force=false): void => {
    const fresh=entries.filter(entry=>force||!seen.has(entry.id));fresh.forEach(entry=>seen.add(entry.id));
    for (const item of collectChatResults(fresh)) {
      const old=results.get(item.key);
      if(!old || item.at >= old.at) results.set(item.key,{...old,...item,...(old?.kind==='visualization'?{kind:'visualization'}:{})});
    }
  };
  const clearIndex = ():void => {results.clear();seen.clear();before=undefined;all=false;incomplete=false;pages=0;message='';};
  const stop = (): void => {generation++;running=false;};
  const hide = (restore=true): void => {
    if(!opened)return;opened=false;stop();panel.close?.();panel.removeAttribute('open');host.classList.remove('has-results');
    button.setAttribute('aria-expanded','false');if(restore)button.focus();
  };
  const reveal = async (item:ChatResult):Promise<void> => {
    if(mobile.matches)hide(false);
    try {
      await opts.jumpTo(item.cursor);
      if(disposed)return;
      const inMessage=(node:HTMLElement)=>node.closest<HTMLElement>('.th-feed__entry')?.dataset.cursor===item.cursor;
      const target=[...host.querySelectorAll<HTMLElement>('[data-result-key]')].find(node=>inMessage(node)&&node.dataset.resultKey===item.key)
        ?? [...host.querySelectorAll<HTMLElement>('[data-image-path]')].find(node=>inMessage(node)&&node.dataset.imagePath===item.path)
        ?? [...host.querySelectorAll<HTMLElement>('.th-chatimg')].find(node=>inMessage(node)&&node.title===item.path);
      if(target) {
        for(let parent=target.parentElement;parent&&parent!==host;parent=parent.parentElement)if(parent instanceof HTMLDetailsElement)parent.open=true;
        target.scrollIntoView?.({block:'center'});
        if(target.matches('.th-chatimg'))target.click();
        else {
          const preview=target.querySelector<HTMLButtonElement>('[data-action=preview]');
          if(preview && preview.getAttribute('aria-expanded')!=='true')preview.click();
          const thumb = target.querySelector<HTMLButtonElement>('.th-chatimg');
          if (thumb) thumb.click();
          else (preview??target).focus({preventScroll:true});
        }
      }
    } catch {message=t('results.failed');paint();}
  };
  const paint = ():void => {
    button.textContent=`${t('results.title')} ${results.size}`;
    scan.textContent=t(running?'results.stop':pages?'results.continue':'results.scan');scan.hidden=all;
    status.textContent=message || (running?t('results.scanning',{n:pages}):all?t(incomplete?'results.incomplete':'results.all'):t('results.loaded'));
    if(!opened)return;
    const query=search.value.trim().toLocaleLowerCase(), fragment=document.createDocumentFragment();
    const filtered=[...results.values()].filter(item=>`${item.name} ${item.path??''}`.toLocaleLowerCase().includes(query)).sort((a,b)=>b.at-a.at);
    const signature=JSON.stringify([query,filtered]);if(signature===paintedList)return;paintedList=signature;
    const focused=list.contains(document.activeElement)?(document.activeElement as HTMLElement).dataset.key:undefined;
    for(const item of filtered) {
      const row=document.createElement('button');row.type='button';row.className='th-chat-results__item';row.title=item.path||item.name;
      row.dataset.key=item.key;
      const icon=document.createElement('span');icon.className='th-chat-results__format';icon.setAttribute('aria-hidden','true');
      icon.textContent=item.kind==='visualization'?'HTML':item.kind==='file'?(item.name.split('.').pop()||'FILE').slice(0,5).toUpperCase():item.kind==='image'?'IMG':item.kind==='audio'?'♫':'▶';
      const text=document.createElement('span');text.className='th-chat-results__label';
      const name=document.createElement('span');name.textContent=item.name;
      const kind=document.createElement('small');kind.textContent=t(item.kind==='visualization'?'chat.visualization.title':`rich.${item.kind==='file'?'resource':item.kind}`);
      text.append(name,kind);row.append(icon,text);
      appendChatTime(row, item.at);
      row.onclick=()=>{void reveal(item);};fragment.append(row);
    }
    if(!filtered.length){const empty=document.createElement('p');empty.className='th-chat-results__empty';empty.textContent=t(query?'results.noMatch':'results.empty');fragment.append(empty);}
    list.replaceChildren(fragment);
    if(focused)[...list.querySelectorAll<HTMLButtonElement>('button')].find(row=>row.dataset.key===focused)?.focus();
  };
  const show = ():void => {
    if(disposed)return;opened=true;host.classList.add('has-results');button.setAttribute('aria-expanded','true');
    if(mobile.matches&&typeof panel.showModal==='function')panel.showModal();else if(typeof panel.show==='function')panel.show();else panel.setAttribute('open','');
    paint();search.focus();
  };
  const scanHistory = async ():Promise<void> => {
    if(running){stop();paint();return;}
    running=true;message='';const current=++generation;paint();
    try {
      // Один проход ограничен 100 страницами; большой разговор можно продолжить с сохранённого курсора.
      for(let batch=0;batch<100;batch++) {
        const page=await transport.feed(session,{limit:100,...(before?{before}:{})});
        if(disposed||!opened||current!==generation)return;
        if(!page.ok){if(page.reason==='cursor-stale')clearIndex();throw new Error(page.reason);}
        merge(page.entries);pages++;incomplete ||= !page.complete || page.skipped>0;
        const moved=page.head!==before;before=page.head;
        if(page.bof){all=true;break;}
        if(!moved)throw new Error('cursor-stalled');
        paint();
      }
    } catch {if(current===generation)message=t('results.failed');}
    finally {if(current===generation){running=false;paint();}}
  };
  const resize=():void=>{if(opened){panel.close?.();panel.removeAttribute('open');show();}};
  mobile.addEventListener('change',resize);
  button.onclick=()=>opened?hide():show();close.onclick=()=>hide();search.oninput=paint;
  scan.onclick=()=>{void scanHistory();};
  panel.addEventListener('cancel',event=>{event.preventDefault();hide();});
  panel.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();hide();}});
  panel.addEventListener('click',event=>{if(event.target===panel){const rect=panel.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)hide();}});
  paint();
  return {
    button,
    update(entries:FeedEntry[],complete:boolean):void {if(disposed)return;merge(entries);if(complete&&!running)all=true;paint();},
    add(entry:FeedEntry):void {if(disposed)return;merge([entry],true);paint();},
    reset():void {stop();clearIndex();paint();},
    teardown():void {disposed=true;hide(false);stop();mobile.removeEventListener('change',resize);panel.remove();button.remove();results.clear();seen.clear();},
  };
}

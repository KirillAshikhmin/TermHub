import type { RichAsset, RichSource } from '@termhub/protocol/rich';
import type { FeedEntry } from './api';
import type { Transport } from './transport';
import type { RichReference } from './rich-markdown';
import { localResource } from './rich-markdown';
import { filePathParts } from './termlinks';
import { resolveSessionPath } from './session-path';
import { t } from './i18n';
import { appendChatTime } from './chat-time';
import { chatImagesExpanded, registerImageToggle } from './chat-image-display';
import type { DocumentLocator } from './office-preview';
import './chat-attachments.css';

const LIMIT = 20 * 1024 * 1024;
const imageFormat = (mime: string, name: string) => /^image\/(?:png|jpeg|gif|webp|svg\+xml|avif|bmp)$/i.test(mime)
  || /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:$|[?#])/i.test(name);
const safeUrl = (s?: string): string | null => {
  try { const u = new URL(s ?? ''); return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null; } catch { return null; }
};
const element = (tag: 'span'|'div'|'button', cls: string, text = '') => {
  const node = document.createElement(tag); node.className = cls; node.textContent = text;
  if (node instanceof HTMLButtonElement) node.type = 'button'; return node;
};
interface Card { box: HTMLElement; urls: string[]; clean: () => void; failed: boolean; load: () => Promise<void>; retry: () => Promise<void> }
interface PreparedAsset { url: string; mime: string; blob?: Blob; tooLarge?: boolean }
const attachmentSize = (size?: number): string => {
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) return '';
  if (size < 1024) return t('rich.sizeBytes',{size:String(size)});
  if (size < 1024 * 1024) return t('rich.sizeKiB',{size:(size / 1024).toFixed(1)});
  return t('rich.sizeMiB',{size:(size / (1024 * 1024)).toFixed(1)});
};
const attachmentFormat = (name: string, asset: RichAsset): string => {
  const extension = name.split(/[?#]/)[0].match(/\.([a-z0-9]{1,8})$/i)?.[1];
  if (extension) return extension.toUpperCase();
  const formats: Record<string,string> = {
    'application/pdf':'PDF', 'application/json':'JSON', 'application/zip':'ZIP',
    'text/plain':'TXT', 'text/markdown':'MD', 'text/csv':'CSV',
    'image/png':'PNG', 'image/jpeg':'JPG', 'image/svg+xml':'SVG', 'image/webp':'WEBP',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'DOCX',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'XLSX',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation':'PPTX',
  };
  return formats[asset.mime ?? ''] ?? ({image:'IMG',audio:'AUDIO',video:'VIDEO',resource:t('rich.resource')}[asset.kind]);
};

export function createChatRichContent(host: HTMLElement, session: string, transport: Transport, onMention?: (text: string) => void) {
  const cards = new Set<Card>(), sources = new Map<string,RichSource>();
  const refs = new Map<HTMLElement,string>();
  let disposed = false;
  let roots: Promise<string[]> | undefined;
  let cwd: Promise<string | undefined> | undefined;
  const allowed = () => !transport.clientScope || transport.clientScope.files;
  const forget = (card: Card) => { card.clean(); card.urls.forEach((url) => URL.revokeObjectURL(url)); cards.delete(card); observer?.unobserve(card.box); };
  const changes = new MutationObserver(() => {
    for (const card of cards) if (!host.contains(card.box)) forget(card);
    for (const node of refs.keys()) if (!host.contains(node)) refs.delete(node);
  });
  changes.observe(host,{subtree:true,childList:true});
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { observer!.unobserve(e.target); const card = [...cards].find((c)=>c.box===e.target); if (card) void card.load(); }
  },{rootMargin:'150px'}) : null;
  const alive = (card: Card) => !disposed && cards.has(card) && host.contains(card.box);
  const local = async (path: string) => {
    roots ??= transport.dirs().then((groups)=>groups.map((g)=>g.root)).catch((e)=>{roots=undefined;throw e;});
    if(!path.startsWith('/'))cwd ??= resolveSessionPath(transport,session).then((p)=>{
      if(!p){cwd=undefined;throw new Error('session-path');}return [p.root,p.subpath].filter(Boolean).join('/');
    }).catch((error)=>{cwd=undefined;throw error;});
    const [all,base]=await Promise.all([roots,path.startsWith('/')?undefined:cwd]);
    const parts = filePathParts(path,all,base); if (!parts) throw new Error('denied'); return parts;
  };
  const embedded = async (asset: RichAsset, card: Card): Promise<Blob> => {
    if (!asset.ref || !transport.feedAsset) throw new Error('unsupported');
    const chunks: Uint8Array<ArrayBuffer>[] = []; let offset = 0, total = -1, mime = asset.mime ?? 'application/octet-stream';
    do {
      if (!alive(card)) throw new Error('cancelled');
      if (!allowed()) throw new Error('denied');
      const result = await transport.feedAsset(session,asset.ref.cursor,asset.ref.index,offset);
      if (!result.ok) throw new Error(result.reason);
      if (!Number.isSafeInteger(result.size) || result.size < 0 || result.size > LIMIT || result.offset !== offset ||
          (total >= 0 && total !== result.size) || typeof result.data !== 'string' || result.data.length > 87384) throw new Error('invalid-chunk');
      total = result.size; mime = result.mime;
      const raw = atob(result.data), chunk = Uint8Array.from(raw,(c)=>c.charCodeAt(0));
      if (chunk.byteLength > 65536 || offset + chunk.length > total || (!chunk.length && !result.eof)) throw new Error('invalid-chunk');
      chunks.push(chunk); offset += chunk.length;
      if (result.eof) { if (offset !== total) throw new Error('invalid-chunk'); break; }
      if (offset >= total) throw new Error('invalid-chunk');
    } while (offset <= LIMIT);
    return new Blob(chunks,{type:mime});
  };
  const drawSource = (node: HTMLElement,id: string) => {
    const source = sources.get(id), href = safeUrl(source?.url);
    const text = source?.title || source?.url || id;
    node.replaceChildren(); node.title = source?.snippet ?? id;
    if (href) { const a = document.createElement('a'); a.href=href; a.target='_blank'; a.rel='noopener noreferrer'; a.textContent=text; node.append(a); }
    else node.textContent = text;
  };
  const source = (id: string): HTMLElement => { const node=element('span','th-rich-source'); refs.set(node,id); drawSource(node,id); return node; };
  const cardFor = (asset: RichAsset, locator: DocumentLocator = {}, at?: number): HTMLElement => {
    const box = element('span','th-rich-card');
    if (asset.path) box.dataset.resultKey=`path:${asset.path}`;
    else if (asset.url) box.dataset.resultKey=`url:${asset.url}`;
    else if (asset.ref) box.dataset.resultKey=`asset:${asset.ref.cursor}:${asset.ref.index}`;
    const name = asset.name || asset.path?.split('/').pop() || asset.url?.split('/').pop()?.split('?')[0] || t(`rich.${asset.kind}`);
    const header = element('span','th-rich-card__header');
    const format = element('span','th-rich-card__format',attachmentFormat(name,asset));
    const details = element('span','th-rich-card__details');
    const label = element('span','th-rich-card__name',name); label.title=asset.path ?? asset.url ?? name;
    const loc = [locator.sheet && `${t('rich.sheet')}: ${locator.sheet}`,locator.range && `${t('rich.range')}: ${locator.range}`,locator.pageNumber && `${t('rich.page')}: ${locator.pageNumber}`].filter(Boolean).join(' · ');
    const meta = element('span','th-rich-card__meta');
    const showSize = (size?: number) => { meta.textContent=[attachmentSize(size),loc].filter(Boolean).join(' · '); meta.hidden=!meta.textContent; };
    showSize(asset.size);
    details.append(label,meta);
    const status = element('span','th-rich-card__status'); status.setAttribute('role','status');
    const actions = element('span','th-rich-card__actions');
    const preview = element('button','th-btn th-rich-card__open',t('rich.open')) as HTMLButtonElement;
    preview.dataset.action='preview'; preview.setAttribute('aria-expanded','false');
    const download = element('button','th-btn th-rich-card__download',t('rich.download')) as HTMLButtonElement;
    download.dataset.action='download';
    actions.append(preview,download); header.append(format,details,actions);
    appendChatTime(actions, at);
    const body = element('span','th-rich-card__body'); body.hidden=true;
    box.append(header,status,body);
    const card: Card = {box,urls:[],clean:()=>{},failed:false,load:async()=>{},retry:async()=>{}}; cards.add(card);
    type Action = 'preview' | 'download';
    const pending = new Set<Action>();
    let loaded=false, retryAction: Action='preview', prepared: PreparedAsset | undefined;
    let preparing: Promise<PreparedAsset> | undefined, downloadLink: HTMLAnchorElement | undefined;
    let image = asset.kind === 'image' || imageFormat(asset.mime ?? '', name);
    let imageExpanded = false;
    let scheduled = false;
    const paintImage = (expanded: boolean) => {
      imageExpanded = expanded;
      body.hidden = !expanded || !loaded;
      preview.setAttribute('aria-expanded', String(expanded));
      preview.textContent = t(expanded ? 'chat.image.collapse' : 'chat.image.expand');
      preview.setAttribute('aria-label', t(expanded ? 'chat.image.collapseNamed' : 'chat.image.expandNamed', { name }));
    };
    const setImageExpanded = (expanded: boolean, lazy = false) => {
      if (!allowed()) return;
      scheduled = expanded && lazy && !!observer && !loaded && !pending.has('preview');
      if (scheduled) { observer!.observe(box); return; }
      paintImage(expanded);
      if (!expanded) {
        observer?.unobserve(box);
        if (retryAction === 'preview') card.failed = false;
      } else if (!loaded && !pending.has('preview')) {
        void perform('preview');
      }
    };
    const bindImage = () => {
      registerImageToggle(preview, expanded => setImageExpanded(expanded, true), () => imageExpanded || scheduled);
      box.classList.add('th-rich-card--image');
      box.addEventListener('click', event => {
        if (event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('button, a')) return;
        preview.click();
      });
    };
    const available = () => {
      if (!alive(card)) throw new Error('cancelled');
      if (!allowed()) throw new Error('denied');
    };
    const updateButtons = () => {
      preview.disabled=!allowed() || (!image && pending.has('preview'));
      download.disabled=!allowed() || pending.has('download');
      box.setAttribute('aria-busy',String(pending.size > 0));
    };
    const resetPreview = () => {
      card.clean(); card.clean=()=>{}; loaded=false;
      body.replaceChildren(); body.hidden=true; preview.setAttribute('aria-expanded','false');
    };
    const prepare = async (): Promise<PreparedAsset> => {
      if (prepared) return prepared;
      if (preparing) return preparing;
      const request = (async (): Promise<PreparedAsset> => {
        available();
        if (asset.unavailable) throw new Error(asset.unavailable);
        let blob: Blob | undefined, url = safeUrl(asset.url), mime=asset.mime ?? '', tooLarge=false;
        if (asset.ref) {
          if (asset.size !== undefined && asset.size > LIMIT) throw new Error('too-large');
          blob=await embedded(asset,card);
        }
        else if (asset.path && localResource(asset.path)) {
          const p=await local(asset.path); available();
          const stat=await transport.fileStat(p.root,p.rel); available();
          showSize(stat.size); mime=stat.mime || mime;
          if (stat.size > LIMIT) {
            url=transport.downloadUrl(p.root,p.rel);
            if (!url) throw new Error('too-large');
            tooLarge=true;
          } else blob=await transport.fileBlob(p.root,p.rel);
        } else if (!url || !url.startsWith('https:')) throw new Error('unsupported');
        available();
        if (blob) {
          if (blob.size > LIMIT) throw new Error('too-large');
          showSize(blob.size); mime=blob.type || mime;
          url=URL.createObjectURL(blob); card.urls.push(url);
        }
        format.textContent=attachmentFormat(name,{...asset,mime});
        downloadLink=document.createElement('a'); downloadLink.hidden=true;
        downloadLink.href=url!; downloadLink.download=name; downloadLink.textContent=t('rich.download');
        if (!blob && !tooLarge) { downloadLink.target='_blank'; downloadLink.rel='noopener noreferrer'; downloadLink.referrerPolicy='no-referrer'; }
        box.append(downloadLink);
        prepared={url:url!,mime,blob,tooLarge};
        return prepared;
      })();
      preparing=request;
      try { return await request; }
      finally { if (preparing === request) preparing=undefined; }
    };
    const perform = async (action: Action): Promise<void> => {
      if (!alive(card) || pending.has(action)) return;
      if (!allowed()) { status.textContent=t('rich.denied'); updateButtons(); return; }
      if (action === 'preview') {
        observer?.unobserve(box);
        if (image && !imageExpanded) return;
        if (loaded) { body.hidden=!body.hidden; preview.setAttribute('aria-expanded',String(!body.hidden)); return; }
      }
      pending.add(action); updateButtons(); card.failed=false;
      status.textContent=t('rich.loading'); box.dataset.state='loading';
      try {
        const {blob,url,mime,tooLarge}=await prepare(); available();
        if (action === 'download') { downloadLink!.click(); status.textContent=''; box.dataset.state='ready'; return; }
        if (tooLarge) throw new Error('too-large');
        const kind = imageFormat(mime, name) ? 'image'
          : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : asset.kind;
        if (kind === 'image' && !image) { image = true; imageExpanded = true; bindImage(); }
        resetPreview(); body.hidden=image && !imageExpanded;
        const mediaError=()=>{
          if (!alive(card)) return;
          card.failed = !image || imageExpanded;
          resetPreview(); prepared=undefined; downloadLink?.remove(); downloadLink=undefined;
          if (image) paintImage(false);
          card.urls.splice(0).forEach((value)=>URL.revokeObjectURL(value));
          retryAction='preview'; status.textContent=t('rich.failed'); box.dataset.state='error';
        };
        if (kind==='image') { const img=document.createElement('img'); img.alt=name; img.referrerPolicy='no-referrer'; img.onerror=mediaError;img.src=url;body.append(img);
          card.clean=()=>{img.onerror=null;img.removeAttribute('src');};
        }
        else if (kind==='audio' || kind==='video') {
          const media=document.createElement(kind); media.controls=true; media.preload='metadata';media.onerror=mediaError; media.src=url; body.append(media);
          card.clean=()=>{media.onerror=null;media.pause();media.removeAttribute('src');media.load();};
        } else if (blob) { const {previewDocument}=await import('./document-preview'); if (!alive(card)) return;
          const clean=await previewDocument(body,blob,name,locator); if (!alive(card)) clean(); else card.clean=clean;
        } else { const a=document.createElement('a'); a.href=url; a.target='_blank'; a.rel='noopener noreferrer'; a.textContent=t('rich.open'); body.append(a); }
        if (!alive(card)) return;
        loaded=true; status.textContent=''; box.dataset.state='ready'; preview.setAttribute('aria-expanded','true');
        if (image) paintImage(imageExpanded);
      } catch (error) {
        if (alive(card)) {
          card.failed=action === 'download' || !image || imageExpanded;
          if (action === 'preview') resetPreview();
          if (image && action === 'preview') paintImage(false);
          retryAction=action; box.dataset.state='error';
          const why=error instanceof Error ? error.message : '';
          status.textContent=t(why==='too-large' ? 'rich.tooLarge' : why==='denied' ? 'rich.denied' : 'rich.failed');
        }
      } finally { pending.delete(action); updateButtons(); }
    };
    card.load=async () => {
      if (!scheduled) return;
      scheduled = false;
      paintImage(true);
      await perform('preview');
    };
    card.retry=()=>{
      if (retryAction === 'preview' && image) paintImage(true);
      return perform(retryAction);
    };
    preview.onclick=()=>{ if (image) setImageExpanded(!imageExpanded); else void perform('preview'); };
    download.onclick=()=>{void perform('download');};
    updateButtons();
    if (!allowed()) status.textContent=t('rich.denied');
    else {
      const external = !!asset.url && !asset.ref && !asset.path;
      if (external) status.textContent=t('rich.external');
      if (image) {
        bindImage();
        paintImage(false);
        if (!external && observer && chatImagesExpanded(host, asset.kind === 'image')) setImageExpanded(true, true);
      }
    }
    return box;
  };
  return {
    reference(ref: RichReference, at?: number): HTMLElement {
      if (ref.kind==='source') return source(ref.id);
      if (ref.kind==='mention') {
        const node=element('span','th-rich-mention');
        const a=document.createElement('a'); a.href=ref.uri; a.textContent=ref.label || ref.uri; a.rel='noopener noreferrer'; node.append(a);
        if (onMention && (!transport.clientScope || transport.clientScope.write)) {
          const button=element('button','th-btn',t('rich.mention')); button.onclick=()=>onMention(`[${ref.label.replace(/[\[\]\n]/g,'')} ](${ref.uri})`.replace(' ]',']')); node.append(button);
        }
        return node;
      }
      if (ref.kind==='file') return cardFor({kind:'resource',path:ref.path},ref,at);
      return cardFor({kind:'image',...(safeUrl(ref.uri) ? {url:ref.uri} : {path:ref.uri}),name:ref.label || ref.uri.split('/').pop()}, {}, at);
    },
    register(entries: FeedEntry[]): void {
      sources.clear();
      for (const entry of entries) for (const s of entry.sources ?? []) if (sources.size < 2000) sources.set(s.id,s);
      for (const [node,id] of refs) drawSource(node,id);
    },
    attach(entry: FeedEntry,box: HTMLElement): void {
      for (const asset of entry.assets ?? []) box.append(cardFor(asset, {}, entry.at));
      if (entry.sources?.length) { const group=document.createElement('details'), title=document.createElement('summary'); title.textContent=t('rich.sources'); group.className='th-rich-sources'; group.append(title); for (const s of entry.sources) group.append(source(s.id)); box.append(group); }
    },
    retry(): void { for (const card of cards) if (card.failed && alive(card)) void card.retry(); },
    teardown(): void { disposed=true; changes.disconnect(); observer?.disconnect(); for (const card of cards) forget(card); refs.clear(); sources.clear(); },
  };
}

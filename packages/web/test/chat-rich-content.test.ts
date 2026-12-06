// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatRichContent } from '../src/chat-rich-content';
import type { Transport } from '../src/transport';
import { t } from '../src/i18n';
const flush = async () => { for (let i=0;i<20;i++) await Promise.resolve(); };
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function setup(over = {}) {
  const host = document.createElement('div'); document.body.append(host);
  const tr = {mode:'lan', dirs:vi.fn().mockResolvedValue([{root:'/work'}]), list:vi.fn().mockResolvedValue([]),
    fileStat:vi.fn().mockResolvedValue({size:5,mime:'image/svg+xml'}), fileBlob:vi.fn().mockResolvedValue(new Blob(['<svg/>'],{type:'image/svg+xml'})),
    feedAsset:vi.fn().mockResolvedValue({ok:true,mime:'image/png',size:3,offset:0,data:'YWJj',eof:true}), downloadUrl:vi.fn().mockReturnValue('/download/file'), ...over} as unknown as Transport;
  vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:test'); vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{});
  const rich = createChatRichContent(host,'sess',tr); return {host,tr,rich};
}
describe('rich content cards', () => {
  it('keeps an image folded when its pending bytes arrive, and expands it by clicking the card without a second transfer', async () => {
    localStorage.clear();
    let finish!: (value: Blob) => void;
    const fileBlob = vi.fn(() => new Promise<Blob>(resolve => { finish = resolve; }));
    const {host,rich} = setup({fileBlob});
    host.append(rich.reference({kind:'file',path:'/work/picture.svg'}),rich.reference({kind:'file',path:'/work/notes.pdf'}));
    const image = host.querySelector<HTMLElement>('.th-rich-card')!;
    const toggle = image.querySelector<HTMLButtonElement>('[data-action=preview]')!;
    toggle.click(); await flush();
    image.querySelector<HTMLElement>('.th-rich-card__name')!.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    finish(new Blob(['<svg/>'], {type:'image/svg+xml'})); await flush();
    expect(image.querySelector<HTMLElement>('.th-rich-card__body')!.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    image.click(); await flush();
    expect(image.querySelector('img')?.src).toBe('blob:test');
    expect(image.querySelector<HTMLElement>('.th-rich-card__body')!.hidden).toBe(false);
    image.addEventListener('click', event => { if (event.target instanceof HTMLAnchorElement) event.preventDefault(); });
    image.querySelector<HTMLButtonElement>('[data-action=download]')!.click(); await flush();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    image.querySelector('img')!.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fileBlob).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLElement>('.th-rich-card:last-child .th-rich-card__body')!.hidden).toBe(true);
    rich.teardown();
  });
  it('offers both actions with known size before reading an attachment', () => {
    const {host,rich,tr}=setup();
    rich.attach({id:'x',kind:'tool',text:'',at:0,assets:[{kind:'resource',name:'Quarterly report.xlsx',size:1536,ref:{cursor:'1:0',index:2}}]},host);
    expect(host.querySelector('.th-rich-card__name')?.textContent).toBe('Quarterly report.xlsx');
    expect(host.querySelector('.th-rich-card__format')?.textContent).toBe('XLSX');
    expect(host.querySelector('.th-rich-card__meta')?.textContent).toContain('1.5');
    expect(host.querySelector<HTMLButtonElement>('[data-action=preview]')?.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector<HTMLButtonElement>('[data-action=download]')?.disabled).toBe(false);
    expect(tr.feedAsset).not.toHaveBeenCalled();
    rich.teardown();
  });
  it('identifies the original result consistently for paths, URLs and inline assets', () => {
    const {host,rich}=setup();
    host.append(rich.reference({kind:'file',path:'/work/report.pdf'}));
    host.append(rich.reference({kind:'media',uri:'https://example.org/plot.png',label:'Plot'}));
    rich.attach({id:'x',kind:'tool',text:'',at:0,assets:[{kind:'image',ref:{cursor:'3:4',index:2}}]},host);
    expect([...host.querySelectorAll<HTMLElement>('.th-rich-card')].map((card)=>card.dataset.resultKey)).toEqual([
      'path:/work/report.pdf','url:https://example.org/plot.png','asset:3:4:2',
    ]);
    rich.teardown();
  });
  it('downloads before preview and reuses the same file when opened', async () => {
    const {host,rich,tr}=setup();host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const downloads: string[]=[];
    host.addEventListener('click',(event)=>{
      if (event.target instanceof HTMLAnchorElement && event.target.hasAttribute('download')) {
        event.preventDefault(); downloads.push(event.target.href);
      }
    });
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();
    download!.click();await flush();
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe('blob:test');
    expect(host.querySelector('a[download]')?.getAttribute('download')).toBe('a.svg');
    expect(downloads).toEqual(['blob:test']);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector<HTMLElement>('.th-rich-card__body')?.hidden).toBe(true);
    const preview=host.querySelector<HTMLButtonElement>('[data-action=preview]')!;
    preview.click();await flush();
    expect(host.querySelector('img')?.src).toBe('blob:test');
    expect(preview.getAttribute('aria-expanded')).toBe('true');
    expect(tr.fileBlob).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    preview.click();expect(preview.getAttribute('aria-expanded')).toBe('false');
    rich.teardown();expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
  it('shares one in-flight transfer between downloading and opening', async () => {
    let resolve!: (blob: Blob)=>void;
    const {host,rich,tr}=setup({fileBlob:vi.fn(()=>new Promise<Blob>((r)=>resolve=r))});
    host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();
    download!.click();download!.click();
    host.querySelector<HTMLButtonElement>('[data-action=preview]')!.click();await flush();
    expect(tr.fileBlob).toHaveBeenCalledTimes(1);
    resolve(new Blob(['<svg/>'],{type:'image/svg+xml'}));await flush();
    expect(host.querySelector('img')?.src).toBe('blob:test');
    expect(host.querySelectorAll('a[download]')).toHaveLength(1);
    expect(download!.disabled).toBe(false);
    rich.teardown();
  });
  it('retries a failed download without opening the preview or duplicating the transfer', async () => {
    let resolve!: (blob: Blob)=>void;
    const fileBlob=vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(()=>new Promise<Blob>((r)=>resolve=r));
    const {host,rich}=setup({fileBlob});host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();
    download!.click();await flush();
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.failed'));
    rich.retry();rich.retry();await flush();
    expect(fileBlob).toHaveBeenCalledTimes(2);
    resolve(new Blob(['<svg/>'],{type:'image/svg+xml'}));await flush();
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe('blob:test');
    expect(host.querySelector('.th-rich-card__status')?.textContent).not.toBe(t('rich.failed'));
    rich.teardown();
  });
  it('blocks download as well as preview when files permission is absent', async () => {
    const {host,rich,tr}=setup({clientScope:{files:false,write:false}});
    host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();expect(download!.disabled).toBe(true);
    download!.click();host.querySelector<HTMLButtonElement>('[data-action=preview]')!.click();await flush();
    expect(tr.dirs).not.toHaveBeenCalled();expect(tr.fileBlob).not.toHaveBeenCalled();
    expect(host.querySelector('a[download]')).toBeNull();
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.denied'));
    rich.teardown();
  });
  it('shows the real size and retains direct LAN download above the preview limit', async () => {
    const {host,rich,tr}=setup({fileStat:vi.fn().mockResolvedValue({size:21*1024*1024,mime:'application/pdf'})});
    host.append(rich.reference({kind:'file',path:'/work/large.pdf'}));
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();download!.click();await flush();
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe('/download/file');
    expect(host.querySelector('.th-rich-card__meta')?.textContent).toContain('21.0');
    host.querySelector<HTMLButtonElement>('[data-action=preview]')!.click();await flush();
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.tooLarge'));
    expect(tr.fileBlob).not.toHaveBeenCalled();
    rich.teardown();
  });
  it('does not allocate a download URL after its card is removed', async () => {
    let resolve!: (blob: Blob)=>void;
    const {host,rich}=setup({fileBlob:vi.fn(()=>new Promise<Blob>((r)=>resolve=r))});
    const card=rich.reference({kind:'file',path:'/work/a.svg'});host.append(card);
    const download=card.querySelector<HTMLButtonElement>('[data-action=download]');
    expect(download).not.toBeNull();download!.click();await flush();
    card.remove();resolve(new Blob(['<svg/>'],{type:'image/svg+xml'}));await flush();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(card.querySelector('a[download]')).toBeNull();rich.teardown();
  });
  it('stops a download if files permission is revoked during metadata lookup', async () => {
    let resolve!: (stat: {size:number;mime:string})=>void;
    const scope={files:true,write:false};
    const {host,rich,tr}=setup({clientScope:scope,fileStat:vi.fn(()=>new Promise((r)=>resolve=r))});
    host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const download=host.querySelector<HTMLButtonElement>('[data-action=download]')!;
    download.click();await flush();scope.files=false;
    resolve({size:5,mime:'image/svg+xml'});await flush();
    expect(tr.fileBlob).not.toHaveBeenCalled();expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(download.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-action=preview]')?.disabled).toBe(true);
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.denied'));
    rich.teardown();
  });
  it('releases an already downloaded file when its card leaves the feed', async () => {
    const {host,rich}=setup();const card=rich.reference({kind:'file',path:'/work/a.svg'});host.append(card);
    card.querySelector<HTMLButtonElement>('[data-action=download]')!.click();await flush();
    card.remove();await vi.waitFor(()=>expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test'));
    rich.teardown();expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
  it('keeps the transfer limit when a remote transport has no direct download URL', async () => {
    const {host,rich,tr}=setup({mode:'relay',downloadUrl:vi.fn().mockReturnValue(null),
      fileStat:vi.fn().mockResolvedValue({size:21*1024*1024,mime:'application/pdf'})});
    host.append(rich.reference({kind:'file',path:'/work/large.pdf'}));
    host.querySelector<HTMLButtonElement>('[data-action=download]')!.click();await flush();
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.tooLarge'));
    expect(tr.fileBlob).not.toHaveBeenCalled();expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(host.querySelector('a[download]')).toBeNull();rich.teardown();
  });
  it('rejects embedded download chunks with an unexpected offset', async () => {
    const {host,rich}=setup({feedAsset:vi.fn().mockResolvedValue({ok:true,mime:'image/png',size:3,offset:1,data:'YWJj',eof:true})});
    rich.attach({id:'x',kind:'tool',text:'',at:0,assets:[{kind:'image',ref:{cursor:'1:0',index:0}}]},host);
    host.querySelector<HTMLButtonElement>('[data-action=download]')!.click();await flush();
    expect(host.querySelector('.th-rich-card__status')?.textContent).toBe(t('rich.failed'));
    expect(URL.createObjectURL).not.toHaveBeenCalled();expect(host.querySelector('a[download]')).toBeNull();rich.teardown();
  });
  it('lazily opens local images when visible while leaving external media untouched', async () => {
    let intersect!: IntersectionObserverCallback;
    const observed=new Set<Element>();
    vi.stubGlobal('IntersectionObserver',class {
      constructor(callback: IntersectionObserverCallback) { intersect=callback; }
      observe(node: Element) { observed.add(node); }
      unobserve(node: Element) { observed.delete(node); }
      disconnect() { observed.clear(); }
    });
    const {host,rich,tr}=setup();
    rich.attach({id:'x',kind:'tool',text:'',at:0,assets:[{kind:'image',path:'/work/a.svg'}]},host);
    const local=host.querySelector<HTMLElement>('.th-rich-card')!;
    const external=rich.reference({kind:'media',uri:'https://example.org/test.png',label:'Plot'});host.append(external);
    expect([...observed]).toEqual([local]);expect(tr.fileBlob).not.toHaveBeenCalled();
    const rect=local.getBoundingClientRect();
    intersect([{target:local,isIntersecting:true,boundingClientRect:rect,intersectionRect:rect,
      intersectionRatio:1,rootBounds:null,time:0}],{} as IntersectionObserver);await flush();
    expect(local.querySelector('img')?.src).toBe('blob:test');expect(external.querySelector('img')).toBeNull();
    expect(local.querySelector('[data-action=preview]')?.getAttribute('aria-expanded')).toBe('true');
    expect(observed.size).toBe(0);rich.teardown();
  });
  it('resolves a relative file again after a temporary session lookup failure',async()=>{
    const list=vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{name:'sess',path:'/work/project'}]);
    const {host,rich,tr}=setup({list});host.append(rich.reference({kind:'file',path:'image.svg'}));
    const button=host.querySelector<HTMLButtonElement>('[data-action=preview]')!;button.click();await flush();
    button.click();await flush();expect(list).toHaveBeenCalledTimes(2);expect(tr.fileBlob).toHaveBeenCalledWith('/work','project/image.svg');rich.teardown();
  });
  it('reloads a media element after a late media error',async()=>{
    const {host,rich,tr}=setup();host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    const button=host.querySelector<HTMLButtonElement>('[data-action=preview]')!;button.click();await flush();
    const first=host.querySelector('img')!;first.dispatchEvent(new Event('error'));
    button.click();await flush();expect(tr.fileBlob).toHaveBeenCalledTimes(2);expect(host.querySelector('img')).not.toBe(first);
    expect(host.querySelectorAll('a[download]')).toHaveLength(1);rich.teardown();
  });
  it('loads local SVG as an inert image with original file download', async () => {
    const {host,rich,tr} = setup(); host.append(rich.reference({kind:'file',path:'/work/Моя схема.svg'}));
    host.querySelector<HTMLButtonElement>('[data-action=preview]')!.click(); await flush();
    expect(tr.fileBlob).toHaveBeenCalledWith('/work','Моя схема.svg'); expect(host.querySelector('img')?.src).toBe('blob:test');
    expect(host.querySelector('a[download]')?.getAttribute('download')).toBe('Моя схема.svg'); rich.teardown();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });
  it('does not fetch external media before a click or read files without permission', async () => {
    const {host,rich,tr} = setup({clientScope:{files:false,write:false}});
    host.append(rich.reference({kind:'media',uri:'https://example.org/test.png',label:'Image'}));
    expect(host.querySelector('img')).toBeNull(); host.append(rich.reference({kind:'file',path:'/work/a.svg'}));
    await flush(); expect(tr.fileBlob).not.toHaveBeenCalled(); rich.teardown();
  });
  it('keeps a late source resolvable and never fabricates missing source URLs', () => {
    const {host,rich} = setup(); host.append(rich.reference({kind:'source',id:'turn1search0'}));
    expect(host.querySelector('a')).toBeNull();
    rich.register([{id:'row',kind:'note',text:'',at:0,sources:[{id:'turn1search0',title:'Docs',url:'https://example.org/docs'}]}]);
    expect(host.querySelector('a')?.href).toBe('https://example.org/docs'); rich.teardown();
  });
  it('validates chunk offsets and does not create blobs after teardown', async () => {
    let resolve!: (value: unknown) => void;
    const {host,rich} = setup({feedAsset:vi.fn(()=>new Promise((r)=>resolve=r))});
    const row = document.createElement('div'); host.append(row);
    rich.attach({id:'x',kind:'tool',text:'',at:0,assets:[{kind:'image',ref:{cursor:'1:0',index:0},mime:'image/png'}]},row);
    row.querySelector<HTMLButtonElement>('[data-action=preview]')!.click(); rich.teardown();
    resolve({ok:true,mime:'image/png',size:3,offset:0,data:'YWJj',eof:true}); await flush(); expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectChatResults, mountChatResults } from '../src/chat-results';
import type { FeedEntry, FeedPage, Transport } from '../src/transport';
import { setLang } from '../src/i18n';

const entry=(id:string,text:string,extra:Partial<FeedEntry>={}):FeedEntry=>({id,cursor:id,at:1,kind:'agent',text,...extra});
const page=(entries:FeedEntry[],head:string,bof:boolean):FeedPage=>({ok:true,agent:'codex',live:false,entries,head,tail:'tail',bof,eof:true,complete:true,skipped:0});
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
let host:HTMLElement, manager:ReturnType<typeof mountChatResults>|undefined;
beforeEach(()=>{setLang('ru');host=document.createElement('main');document.body.append(host);});
afterEach(()=>{manager?.teardown();manager=undefined;host.remove();vi.restoreAllMocks();});

describe('conversation results',()=>{
  it('deduplicates real resources, prefers visualization, and ignores code examples and sources',()=>{
    const refs=collectChatResults([
      entry('one','[Report](/r/report.pdf) ![Plot](/r/plot.png)\n`[Fake](/r/fake.pdf)`\n```\nvisualize{"path":"/r/fake.html"}\n```\ncitesource'),
      entry('two','visualize{"path":"/r/app.html","mode":"wide"}',{at:2,assets:[{kind:'resource',path:'/r/app.html'},{kind:'resource',path:'/r/report.pdf',size:42}]}),
      entry('three','',{assets:[{kind:'image',name:'upload.png',ref:{cursor:'asset',index:0}}]}),
    ]);
    expect(refs.map(x=>x.key).sort()).toEqual(['asset:asset:0','path:/r/app.html','path:/r/plot.png','path:/r/report.pdf']);
    expect(refs.find(x=>x.key==='path:/r/app.html')?.kind).toBe('visualization');
    expect(refs.find(x=>x.key==='path:/r/report.pdf')?.cursor).toBe('two');
  });
  it('filters results and opens the original message',async()=>{
    const jumpTo=vi.fn(async()=>{});
    manager=mountChatResults(host,'s',{} as Transport,{jumpTo});host.append(manager.button);
    manager.update([entry('a','[Report](/r/report.pdf)'),entry('b','[Data](/r/data.xlsx)')],true);
    manager.button.click();
    const search=host.querySelector<HTMLInputElement>('input[type=search]')!;search.value='report';search.dispatchEvent(new Event('input'));
    expect(host.querySelectorAll('.th-chat-results__item')).toHaveLength(1);
    host.querySelector<HTMLButtonElement>('.th-chat-results__item')!.click();await flush();
    expect(jumpTo).toHaveBeenCalledWith('a');
  });
  it('indexes bare images in agent prose without treating code samples as results',()=>{
    const found=collectChatResults([entry('a','Saved /tmp/plot.png\n\n```sh\ncp /tmp/sample.png /tmp/example.png\n```')]);
    expect(found.map(item=>item.key)).toEqual(['path:/tmp/plot.png']);
  });
  it('opens the indexed occurrence when two messages reference the same file',async()=>{
    const previews:HTMLButtonElement[]=[];
    for(const cursor of ['old','new']){
      const row=document.createElement('div');row.className='th-feed__entry';row.dataset.cursor=cursor;
      const card=document.createElement('span');card.dataset.resultKey='path:/r/report.pdf';
      const preview=document.createElement('button');preview.dataset.action='preview';preview.setAttribute('aria-expanded','false');
      preview.onclick=()=>preview.setAttribute('aria-expanded','true');previews.push(preview);card.append(preview);row.append(card);host.append(row);
    }
    manager=mountChatResults(host,'s',{} as Transport,{jumpTo:async()=>{}});host.append(manager.button);
    manager.update([entry('old','[Old](/r/report.pdf)'),entry('new','[New](/r/report.pdf)',{at:2})],true);
    manager.button.click();host.querySelector<HTMLButtonElement>('.th-chat-results__item')!.click();await flush();
    expect(previews[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(previews[1]!.getAttribute('aria-expanded')).toBe('true');
  });
  it('scans past empty moving pages and publishes older files without fetching bytes',async()=>{
    const feed=vi.fn().mockResolvedValueOnce(page([entry('new','[New](/r/new.pdf)')],'head2',false))
      .mockResolvedValueOnce(page([],'head1',false))
      .mockResolvedValueOnce(page([entry('old','[Old](/r/old.pdf)')],'head0',true));
    const fileBlob=vi.fn();manager=mountChatResults(host,'s',{feed,fileBlob} as unknown as Transport,{jumpTo:async()=>{}});host.append(manager.button);
    manager.update([],false);manager.button.click();host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();await flush();
    expect(feed).toHaveBeenCalledTimes(3);expect(feed.mock.calls[2]?.[1]).toMatchObject({before:'head1'});
    expect(host.querySelectorAll('.th-chat-results__item')).toHaveLength(2);
    expect(host.querySelector('.th-chat-results__status')?.textContent).toContain('Вся история');expect(fileBlob).not.toHaveBeenCalled();
  });
  it('ignores a late page after closing and can retry a connection error',async()=>{
    let release!:(value:unknown)=>void;
    const feed=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;})).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page([entry('ok','[Recovered](/r/ok.pdf)')],'head',true));
    manager=mountChatResults(host,'s',{feed} as unknown as Transport,{jumpTo:async()=>{}});host.append(manager.button);manager.update([],false);
    manager.button.click();host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();
    host.querySelector<HTMLButtonElement>('[data-action=close-results]')!.click();
    release(page([entry('late','[Late](/r/late.pdf)')],'late',false));await flush();
    manager.button.click();expect(host.querySelectorAll('.th-chat-results__item')).toHaveLength(0);
    host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();await flush();
    expect(host.querySelector('.th-chat-results__status')?.textContent).toContain('Не удалось');
    host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();await flush();
    expect(host.querySelector('.th-chat-results__item')?.textContent).toContain('ok.pdf');
  });
  it('discards stale history results before retrying a replacement transcript',async()=>{
    const feed=vi.fn().mockResolvedValueOnce(page([entry('old','[Old](/r/old.pdf)')],'h',false))
      .mockResolvedValueOnce({ok:false,reason:'cursor-stale',detail:''})
      .mockResolvedValueOnce(page([entry('new','[New](/r/new.pdf)')],'new-head',true));
    manager=mountChatResults(host,'s',{feed} as unknown as Transport,{jumpTo:async()=>{}});host.append(manager.button);
    manager.button.click();host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();await flush();
    expect(host.querySelectorAll('.th-chat-results__item')).toHaveLength(0);
    host.querySelector<HTMLButtonElement>('[data-action=scan-results]')!.click();await flush();
    expect(host.querySelectorAll('.th-chat-results__item')).toHaveLength(1);
    expect(host.querySelector('.th-chat-results__item')?.textContent).toContain('new.pdf');
    expect(feed.mock.calls[2]?.[1]).not.toHaveProperty('before');
  });
});

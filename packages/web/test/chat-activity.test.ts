// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { reduceActivity, mountChatActivity } from '../src/chat-activity';
import type { FeedEntry } from '../src/api';
const row = (id:string, activity:FeedEntry['activity']):FeedEntry => ({id,kind:'tool',text:'',at:0,activity});
describe('loaded activity state',()=>{
  it('replaces plans, merges partial task updates and deduplicates entries',()=>{
    const first=row('a',[{kind:'plan',items:[{text:'old',status:'pending'}]}]);
    const latest=row('b',[{kind:'plan',items:[{text:'new',status:'completed'}]},{kind:'task',id:'42',status:'completed'}]);
    const state=reduceActivity([first,latest,latest]);
    expect(state.plan?.items[0]?.text).toBe('new'); expect(state.tasks.get('42')?.subject).toBeUndefined();
    const earlier=row('c',[{kind:'task',id:'42',subject:'Real task',status:'pending'}]);
    expect(reduceActivity([earlier,latest]).tasks.get('42')).toMatchObject({subject:'Real task',status:'completed'});
  });
  it('keeps completed agents completed after messages and displays parent hierarchy',()=>{
    const rows=[row('1',[{kind:'agent',id:'thread',name:'/root/research',parent:'/root',status:'started'}]),row('2',[{kind:'agent',id:'thread',status:'completed'}]),row('3',[{kind:'agent-message',author:'/root/research',text:'Report'}])];
    expect(reduceActivity(rows).agents.get('thread')?.status).toBe('completed');
    const host=document.createElement('div'),panel=mountChatActivity(host); panel.update(rows,false);
    expect(host.textContent).toContain('/root/research'); expect(host.querySelector('[data-complete=false]')).not.toBeNull(); panel.teardown();
  });
  it('keeps a single compact summary and preserves expansion when activity changes',()=>{
    const host=document.createElement('div'), panel=mountChatActivity(host);
    const rows=[row('1',[{kind:'plan',items:[{text:'First',status:'completed'},{text:'Next',status:'pending'}]}, {kind:'agent',id:'a',status:'running'}])];
    panel.update(rows,false);
    const details=host.querySelector('details')!;
    expect(host.querySelectorAll('summary')).toHaveLength(1);
    expect(details.querySelector('summary')?.textContent).toContain('1/2');
    expect(details.querySelector('summary')?.textContent).toContain('1');
    expect(details.open).toBe(false);
    details.open=true; panel.update(rows,true);
    expect(details.open).toBe(true);
    expect(details.querySelector('small')?.hidden).toBe(true);
    panel.teardown();
  });
});

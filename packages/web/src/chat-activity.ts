import type { RichActivity } from '@termhub/protocol/rich';
import type { FeedEntry } from './api';
import { t } from './i18n';
type Plan = Extract<RichActivity,{kind:'plan'}>;
type Task = Extract<RichActivity,{kind:'task'}>;
type Agent = Extract<RichActivity,{kind:'agent'}>;

export function reduceActivity(entries: FeedEntry[]) {
  let plan: Plan | undefined;
  const tasks=new Map<string,Task>(), agents=new Map<string,Agent>(), seen=new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) continue; seen.add(entry.id);
    for (const event of entry.activity ?? []) {
      if (event.kind==='plan') plan=event;
      else if (event.kind==='task') tasks.set(event.id,{...tasks.get(event.id),...event});
      else if (event.kind==='agent') {
        const previous=agents.get(event.id);
        agents.set(event.id,{...previous,...event,
          ...(event.status==='interacted' && previous && ['completed','interrupted','failed'].includes(previous.status) ? {status:previous.status} : {})});
      }
    }
  }
  return {plan,tasks,agents};
}

export function mountChatActivity(host: HTMLElement) {
  const root=document.createElement('details'); root.className='th-chat-activity'; root.hidden=true; host.append(root);
  const summary=document.createElement('summary'); summary.className='th-chat-activity__summary';
  const plans=document.createElement('section'), agents=document.createElement('section');
  const pTitle=document.createElement('span'),aTitle=document.createElement('span');
  const content=document.createElement('div');content.className='th-chat-activity__content';
  const pBody=document.createElement('div'),aBody=document.createElement('div'),hint=document.createElement('small');
  hint.textContent=t('rich.partial');summary.append(pTitle,aTitle);plans.append(pBody);agents.append(aBody);content.append(plans,agents,hint);root.append(summary,content);
  const status=(s:string) => t(s==='failed'?'rich.failedStatus':`rich.${s}`);
  const line=(text:string,s?:string,detail?:string) => {
    const row=document.createElement('div');row.className='th-chat-activity__row';
    const mark=document.createElement('span'); mark.className='th-chat-activity__status';mark.textContent=s ? status(s) : '·';
    const label=document.createElement('span');label.textContent=text;row.append(mark,label); if(detail) row.title=detail;return row;
  };
  return {
    update(entries:FeedEntry[],complete:boolean):void {
      const state=reduceActivity(entries),tasks=[...state.tasks.values()].filter((task)=>task.status!=='deleted');
      const steps=state.plan?.items ?? [];
      root.hidden=!(steps.length||tasks.length||state.agents.size); root.dataset.complete=String(complete);hint.hidden=complete;
      plans.hidden=pTitle.hidden=!(steps.length||tasks.length);agents.hidden=aTitle.hidden=!state.agents.size;
      pTitle.textContent=`${t('rich.planShort')} ${[...steps,...tasks].filter((item)=>item.status==='completed').length}/${steps.length+tasks.length}`;
      aTitle.textContent=`${t('rich.agentsShort')} ${state.agents.size}`;pBody.replaceChildren();aBody.replaceChildren();
      if(state.plan?.explanation){const p=document.createElement('p');p.textContent=state.plan.explanation;pBody.append(p);}
      steps.forEach((step)=>pBody.append(line(step.text,step.status,step.activeForm)));
      tasks.forEach((task)=>pBody.append(line(task.subject||t('rich.unknownTask',{id:task.id}),task.status,[task.description,task.owner,task.activeForm].filter(Boolean).join('\n'))));
      [...state.agents.values()].sort((a,b)=>(a.name??a.id).localeCompare(b.name??b.id)).forEach((agent)=>{
        const name=agent.name||agent.id, row=line(name,agent.status,[agent.parent,agent.model,agent.reasoningEffort,agent.task].filter(Boolean).join('\n'));
        row.style.paddingInlineStart=`${Math.min(4,Math.max(0,name.split('/').filter(Boolean).length-2))*12}px`;
        aBody.append(row);
      });
    },
    teardown():void{root.remove();},
  };
}

export interface WidgetState { modelContent: unknown; privateContent: unknown }
const PREFIX='termhub.widget.v1.';
const bytes=(value:string)=>new TextEncoder().encode(value).length;

export function normalizeWidgetState(raw:unknown):WidgetState {
  const seen=new Set<object>();
  const check=(value:unknown,depth:number):void=>{
    if(depth>20) throw new Error('state-depth');
    if(value===null||typeof value==='string'||typeof value==='boolean')return;
    if(typeof value==='number'&&Number.isFinite(value))return;
    if(!value||typeof value!=='object'||seen.has(value))throw new Error('state-json');
    seen.add(value);
    if(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw new Error('state-object');
    for(const v of Object.values(value))check(v,depth+1);
    seen.delete(value);
  };
  check(raw,0);
  if(raw!==null&&(!raw||typeof raw!=='object'||Array.isArray(raw)))throw new Error('state-object');
  const object=raw as Record<string,unknown>|null;
  const result={modelContent:object?.modelContent??null,privateContent:object?.privateContent??null};
  const json=JSON.stringify(result);if(bytes(json)>16384)throw new Error('state-size');return JSON.parse(json) as WidgetState;
}

export function createWidgetState(identity:string,session:string) {
  const key=PREFIX+JSON.stringify([identity,session]);
  const state=new Map<string,{at:number;value:WidgetState}>();
  try {
    const raw=localStorage.getItem(key);
    if(raw&&bytes(raw)<=512*1024){
      const parsed:unknown=JSON.parse(raw);
      if(Array.isArray(parsed))for(const entry of parsed.slice(-64)){
        if(!entry||typeof entry.path!=='string'||entry.path.length>4096||!Number.isFinite(entry.at)||entry.at<Date.now()-30*86400000)continue;
        try {state.set(entry.path,{at:entry.at,value:normalizeWidgetState(entry.value)});}catch{/* Повреждённую запись пропускаем. */}
      }
    }
  }catch{/* Хранилище необязательно для работы виджета. */}
  const save=():boolean=>{
    try {
      const entries=[...state].sort((a,b)=>a[1].at-b[1].at);
      let raw='';
      do {raw=JSON.stringify(entries.map(([path,item])=>({path,...item})));if(entries.length<=64&&bytes(raw)<=512*1024)break;state.delete(entries.shift()![0]);}while(entries.length);
      localStorage.setItem(key,raw);
      // Общий объём ограничен и между сессиями: старые наборы постепенно удаляются.
      const keys=Object.keys(localStorage).filter((k)=>k.startsWith(PREFIX));
      let count=keys.length;
      let total=keys.reduce((n,k)=>n+bytes(localStorage.getItem(k)??''),0);
      for(const k of keys)if(k!==key&&(count>64||total>2*1024*1024)){total-=bytes(localStorage.getItem(k)??'');localStorage.removeItem(k);count--;}
      return true;
    }catch{return false;}
  };
  return {
    get(path:string):WidgetState|null {const value=state.get(path)?.value;return value?normalizeWidgetState(value):null;},
    set(path:string,value:unknown):boolean {state.set(path,{at:Date.now(),value:normalizeWidgetState(value)});return save();},
    clear(path:string):void {state.delete(path);save();},
    context(paths:Iterable<string>):string {
      const values:Array<{path:string;modelContent:unknown}>=[];let size=0,omitted=0;
      for(const path of new Set(paths)){const value=state.get(path)?.value.modelContent;if(value===undefined||value===null)continue;
        const item={path,modelContent:value},cost=bytes(JSON.stringify(item));if(size+cost>32768){omitted++;continue;}values.push(item);size+=cost;
      }
      return values.length ? '\n\n<termhub_widget_context>\n'+JSON.stringify({widgets:values,...(omitted?{omitted}: {})})+'\n</termhub_widget_context>' : '';
    },
  };
}

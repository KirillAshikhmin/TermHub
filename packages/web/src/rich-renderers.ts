import { t } from './i18n';

let diagramId = 0;
let diagrams: Promise<void> = Promise.resolve();

/** Только результат генератора. Чужой HTML никогда сюда не передаётся. */
export async function safeGeneratedSvg(svg: string): Promise<DocumentFragment> {
  const { default: purify } = await import('dompurify');
  const frag = purify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ['foreignObject', 'script', 'image', 'a', 'animate', 'set'] });
  // CSS генератора превращаем в разрешённые свойства самих SVG-узлов. Таблица
  // стилей не монтируется в документ и не может затронуть интерфейс чата.
  const property=/^(?:width|height|max-width|fill(?:-opacity|-rule)?|stroke(?:-width|-opacity|-dasharray|-dashoffset|-linecap|-linejoin)?|color|opacity|font-(?:family|size|weight|style)|text-anchor|dominant-baseline|paint-order|marker-(?:start|mid|end))$/;
  const valueSafe=(value:string)=>!/[\\<>@]/.test(value)&&!value.replace(/url\(\s*['"]?#[\w-]+['"]?\s*\)/g,'').includes('url(');
  for(const style of frag.querySelectorAll('style')){
    try {
      const sheet=new CSSStyleSheet();sheet.replaceSync(style.textContent??'');
      for(const rule of sheet.cssRules){
        if(!('selectorText' in rule)||!('style' in rule))continue;
        const entry=rule as CSSStyleRule;
        for(const node of frag.querySelectorAll<SVGElement>(entry.selectorText)){
          for(let i=0;i<entry.style.length;i++){
            const key=entry.style.item(i),value=entry.style.getPropertyValue(key);
            if(property.test(key)&&valueSafe(value)&&!node.style.getPropertyValue(key))node.style.setProperty(key,value);
          }
        }
      }
    }catch{/* Некорректные правила не нужны для геометрии схемы. */}
    style.remove();
  }
  for (const node of frag.querySelectorAll('*')) {
    const style=(node as SVGElement).style;
    if(style){
      for(const key of Array.from({length:style.length},(_,i)=>style.item(i))){
        if(!property.test(key)||!valueSafe(style.getPropertyValue(key)))style.removeProperty(key);
      }
    }
    for (const attr of [...node.attributes]) {
      if (/href$/i.test(attr.name) && !/^#[\w-]+$/.test(attr.value) || (attr.name!=='style'&&!valueSafe(attr.value))) node.removeAttribute(attr.name);
    }
  }
  return frag;
}

export function enhanceRichContent(root: ParentNode): void {
  for (const node of root.querySelectorAll<HTMLElement>('.th-math')) {
    void (async () => {
      const source = node.dataset.source ?? '';
      try {
        const [{ default: katex }] = await Promise.all([import('katex'), import('katex/dist/katex.min.css')]);
        const { default: purify } = await import('dompurify');
        const html = katex.renderToString(source, { displayMode: node.classList.contains('th-math--display'),
          throwOnError: true, trust: false, strict: 'error', maxExpand: 500, maxSize: 20, output: 'htmlAndMathml' });
        const frag = purify.sanitize(html, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['a', 'img', 'script'] });
        if (node.dataset.source === source) node.replaceChildren(frag);
      } catch { node.classList.add('th-rich-error'); node.title = t('rich.renderError') + '\n' + source; }
    })();
  }
  for (const box of root.querySelectorAll<HTMLElement>('.th-mermaid')) {
    const source = box.querySelector('code')?.textContent ?? '';
    diagrams = diagrams.then(async () => {
      const output = box.querySelector<HTMLElement>('.th-mermaid__diagram')!;
      let id = '';
      try {
        if (source.length > 16000) throw new Error('limit');
        const { default: mermaid } = await import('mermaid');
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
          maxTextSize: 16000, maxEdges: 300, htmlLabels: false, flowchart: { htmlLabels: false }, theme: 'neutral',
          secure: ['securityLevel','startOnLoad','maxTextSize','maxEdges','htmlLabels','flowchart','themeCSS'] });
        id = `th-mermaid-${++diagramId}`;
        const result = await mermaid.render(id, source);
        output.replaceChildren(await safeGeneratedSvg(result.svg));
        box.querySelector('details')!.open = false;
      } catch { output.textContent = t('rich.renderError'); output.classList.add('th-rich-error'); }
      finally { if (id) document.getElementById('d' + id)?.remove(); }
    }).catch(() => {});
  }
}

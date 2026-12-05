import { Unzip, UnzipInflate, strFromU8 } from 'fflate';
import { t } from './i18n';

export interface DocumentLocator { sheet?: string; range?: string; pageNumber?: string }
const XML_LIMIT = 8 * 1024 * 1024;
const nodes = (root: Document | Element, name: string): Element[] => [...root.getElementsByTagName('*')].filter((e) => e.localName === name);
const childText = (root: Element, name: string) => nodes(root, name).map((n) => n.textContent ?? '').join('');

/** Архив разбирается только в памяти. Ни пути ZIP, ни ссылки документа не открываются. */
export function officePreview(bytes: Uint8Array, name: string, locator: DocumentLocator = {}): HTMLElement {
  let expanded = 0, count = 0;
  if(bytes.byteLength>20*1024*1024)throw new Error('archive-limit');
  const files:Record<string,Uint8Array>={};
  const pending=new Set<string>();
  let failure:Error|undefined;
  const archive=new Unzip((file)=>{
    if(++count>3000){failure=new Error('archive-limit');return;}
    if(!/^(?:word\/document\.xml|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)|ppt\/slides\/slide\d+\.xml)$/.test(file.name))return;
    if(pending.has(file.name)||files[file.name]||(file.originalSize??0)>XML_LIMIT){failure=new Error('archive-limit');return;}
    pending.add(file.name);let size=0;const chunks:Uint8Array[]=[];
    file.ondata=(error,data,final)=>{
      if(error){failure=error;return;}
      size+=data.length;expanded+=data.length;
      if(size>XML_LIMIT||expanded>24*1024*1024){failure=new Error('archive-limit');file.terminate();return;}
      chunks.push(data);
      if(final){const body=new Uint8Array(size);let at=0;for(const chunk of chunks){body.set(chunk,at);at+=chunk.length;}files[file.name]=body;pending.delete(file.name);}
    };
    file.start();
  });
  archive.register(UnzipInflate);
  // Считаем фактический выход потока. Полям размера внутри ZIP доверять нельзя.
  for(let at=0;at<bytes.length;at+=4096){archive.push(bytes.subarray(at,at+4096),at+4096>=bytes.length);if(failure)throw failure;}
  if(pending.size)throw new Error('archive-incomplete');
  const xml = (path: string): Document => {
    const data = files[path]; if (!data) throw new Error('missing-part');
    const text = strFromU8(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('xml-entity');
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('xml-invalid');
    return doc;
  };
  const root = document.createElement('div'); root.className = 'th-office';
  if (/\.docx$/i.test(name)) {
    for (const para of nodes(xml('word/document.xml'), 'p').slice(0, 2000)) {
      const p = document.createElement('p'); p.textContent = childText(para, 't'); root.append(p);
    }
  } else if (/\.xlsx$/i.test(name)) {
    const shared = files['xl/sharedStrings.xml'] ? nodes(xml('xl/sharedStrings.xml'), 'si').map((n) => childText(n, 't')) : [];
    const rels = new Map(nodes(xml('xl/_rels/workbook.xml.rels'), 'Relationship').filter((r) => r.getAttribute('TargetMode') !== 'External')
      .map((r) => [r.getAttribute('Id'), r.getAttribute('Target') ?? '']));
    const sheets = nodes(xml('xl/workbook.xml'), 'sheet').slice(0, 100);
    const select = document.createElement('select'); select.setAttribute('aria-label', t('rich.sheet'));
    const body = document.createElement('div'); body.className = 'th-md__tablewrap'; root.append(select, body);
    sheets.forEach((s, i) => { const opt = document.createElement('option'); opt.value = String(i); opt.textContent = s.getAttribute('name'); select.append(opt); });
    const selected = sheets.findIndex((s) => s.getAttribute('name') === locator.sheet); select.value = String(Math.max(0, selected));
    const draw = () => {
      body.replaceChildren(); const sheet = sheets[Number(select.value)]; if (!sheet) return;
      const id = sheet.getAttribute('r:id') ?? [...sheet.attributes].find((a) => a.localName === 'id')?.value;
      const target = rels.get(id ?? '') ?? '';
      const path = target.startsWith('/xl/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
      if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) throw new Error('sheet-path');
      const table = document.createElement('table'); table.className = 'th-md__table';
      let cells = 0;
      for (const row of nodes(xml(path), 'row').slice(0, 1000)) {
        const tr = document.createElement('tr');
        for (const cell of nodes(row, 'c').slice(0, 100)) {
          if (++cells > 5000) break;
          const td = document.createElement('td'), value = childText(cell, 'v');
          td.dataset.cell = cell.getAttribute('r') ?? ''; td.title = td.dataset.cell;
          td.textContent = cell.getAttribute('t') === 's' ? shared[Number(value)] ?? value : cell.getAttribute('t') === 'inlineStr' ? childText(cell, 't') : value;
          if (inRange(td.dataset.cell, locator.range)) td.classList.add('is-cited'); tr.append(td);
        }
        table.append(tr); if (cells >= 5000) break;
      }
      body.append(table);
    };
    select.onchange = () => { try { draw(); } catch { body.textContent = t('rich.noPreview'); } }; draw();
  } else if (/\.pptx$/i.test(name)) {
    Object.keys(files).filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort((a,b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0])).slice(0, 200).forEach((path) => {
      const section = document.createElement('section'); section.className = 'th-office__slide';
      const h = document.createElement('h3'); h.textContent = t('rich.page') + ' ' + path.match(/\d+/)![0]; section.append(h);
      for (const text of nodes(xml(path), 't').slice(0, 1000)) { const p = document.createElement('p'); p.textContent = text.textContent; section.append(p); }
      if (path.match(/\d+/)![0] === locator.pageNumber) section.classList.add('is-cited'); root.append(section);
    });
  } else throw new Error('unsupported');
  return root;
}

function inRange(cell: string, range?: string): boolean {
  const coord = (s: string): [number,number] | null => {
    const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/i.exec(s); if (!m) return null;
    return [[...m[1]!.toUpperCase()].reduce((n,c) => n*26+c.charCodeAt(0)-64,0),Number(m[2])];
  };
  const [a,b] = (range ?? '').split(':'); const p = coord(cell), lo = coord(a ?? ''), hi = coord(b ?? a ?? '');
  return !!p && !!lo && !!hi && p[0] >= lo[0] && p[0] <= hi[0] && p[1] >= lo[1] && p[1] <= hi[1];
}

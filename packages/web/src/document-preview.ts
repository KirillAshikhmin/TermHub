import { t } from './i18n';
import type { DocumentLocator } from './office-preview';

/** Только чтение содержимого; исходные документы никогда не становятся iframe/HTML. */
export async function previewDocument(host: HTMLElement, blob: Blob, name: string, locator: DocumentLocator = {}): Promise<() => void> {
  if (blob.size > 20 * 1024 * 1024) throw new Error('too-large');
  if (/\.pdf$/i.test(name) || blob.type === 'application/pdf') {
    const pdf = await import('pdfjs-dist');
    const { default: worker } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdf.GlobalWorkerOptions.workerSrc = worker;
    const task = pdf.getDocument({ data: new Uint8Array(await blob.arrayBuffer()),
      useSystemFonts: true, disableFontFace: true, useWorkerFetch: false, maxImageSize: 4_000_000 });
    let dead = false;
    const doc = await task.promise;
    const nav = document.createElement('div'); nav.className = 'th-rich__nav';
    const select = document.createElement('input'); select.type = 'number'; select.min = '1'; select.max = String(doc.numPages);
    select.value = String(Math.max(1, Math.min(doc.numPages, Number(locator.pageNumber) || 1)));
    select.setAttribute('aria-label', t('rich.page'));
    const label = document.createElement('span'); label.textContent = ` / ${doc.numPages}`;
    nav.append(select, label); const canvas = document.createElement('canvas'); host.replaceChildren(nav, canvas);
    let render: ReturnType<Awaited<ReturnType<typeof doc.getPage>>['render']> | undefined;
    let serial = 0;
    const draw = async () => {
      const generation = ++serial; render?.cancel();
      const page = await doc.getPage(Math.max(1, Math.min(doc.numPages, Number(select.value) || 1)));
      if (dead || generation !== serial) return;
      const base = page.getViewport({scale:1}), scale = Math.min(2, 1200/base.width, Math.sqrt(4_000_000/(base.width*base.height)));
      const viewport = page.getViewport({scale}); canvas.width = viewport.width; canvas.height = viewport.height;
      render = page.render({canvas, viewport}); await render.promise; page.cleanup();
    };
    select.onchange = () => { void draw().catch(() => {}); };
    try { await draw(); } catch { await task.destroy(); throw new Error('pdf-render'); }
    return () => { dead = true; ++serial; render?.cancel(); void task.destroy(); };
  }
  if (/\.(?:docx|xlsx|pptx)$/i.test(name)) {
    const { officePreview } = await import('./office-preview'); host.replaceChildren(officePreview(new Uint8Array(await blob.arrayBuffer()), name, locator));
    return () => {};
  }
  if (/^(?:text\/|application\/(?:json|xml|javascript))/.test(blob.type) || /\.(?:txt|md|csv|json|xml|ya?ml|toml|log|html?|css|[cm]?[jt]sx?|py|sh|rs|go)$/i.test(name)) {
    const pre = document.createElement('pre'); pre.className = 'th-rich__text'; pre.textContent = await blob.slice(0, 256*1024).text(); host.replaceChildren(pre); return () => {};
  }
  host.textContent = t('rich.unsupported'); return () => {};
}

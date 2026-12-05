import { t } from './i18n';

export type RichReference =
  | { kind: 'file'; path: string; purpose?: string; artifactKind?: string; sheet?: string; range?: string; pageNumber?: string }
  | { kind: 'media'; uri: string; label: string }
  | { kind: 'source'; id: string }
  | { kind: 'mention'; uri: string; label: string };

export function localResource(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(path) && !/[\u0000-\u001f\u007f]/.test(path);
}

/** Маркеры маскируются до Markdown, но внутри кода/ссылок возвращаются буквально. */
export function renderRichMarkdown(text: string, markdown: (text: string) => DocumentFragment,
  render?: (ref: RichReference) => HTMLElement): DocumentFragment {
  let prefix = '\ue000THRICH';
  while (text.includes(prefix)) prefix += 'X';
  const items: Array<{ raw: string; node: () => Node }> = [];
  const token = (raw: string, node: () => Node) => `${prefix}${items.push({ raw, node }) - 1}\ue001`;
  const reference = (raw: string, refs: RichReference[]) => render ? token(raw, () => {
    const span = document.createElement('span');
    span.className = 'th-rich-references';
    refs.forEach((ref) => span.append(render(ref)));
    return span;
  }) : raw;
  let masked = text.replace(/:codex-file-citation\{([^{}\n]{1,8192})\}/g, (raw, body: string) => {
    const attrs: Record<string, string> = {};
    let end = 0;
    for (const m of body.matchAll(/([a-z_]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/g)) {
      if (body.slice(end, m.index).trim()) return raw;
      try { attrs[m[1]!] = m[2]!.startsWith('"') ? JSON.parse(m[2]!) : m[2]!.replace(/^'|'$/g, ''); } catch { return raw; }
      end = m.index + m[0].length;
    }
    if (body.slice(end).trim() || !attrs.path || !localResource(attrs.path)) return raw;
    const ref: Extract<RichReference, {kind:'file'}> = { kind: 'file', path: attrs.path };
    for (const [key, dest] of [['purpose','purpose'],['artifact_kind','artifactKind'],['sheet','sheet'],['range','range'],['page_number','pageNumber']] as const) {
      if (attrs[key]) ref[dest] = attrs[key]!.slice(0, 512);
    }
    return reference(raw, [ref]);
  }).replace(/cite([^\n]{1,2048})/g, (raw, ids: string) => {
    const parts = ids.split('');
    return parts.length <= 16 && parts.every((id) => /^[\w.-]{1,128}$/.test(id))
      ? reference(raw, parts.map((id) => ({ kind: 'source', id }))) : raw;
  }).replace(/(!?)\[([^\]\n]{0,512})\]\(([^\n]{1,4096}?)\)/g, (raw, image: string, label: string, uri: string) => {
    uri = uri.replace(/^<|>$/g, '');
    if (image && (localResource(uri) || /^https:\/\//i.test(uri))) return reference(raw, [{ kind: 'media', uri, label }]);
    if (!image && localResource(uri) && /\.(?:pdf|docx|xlsx|pptx|csv|zip|png|jpe?g|svg|webp|mp[34]|wav|ogg)$/i.test(uri)) return reference(raw, [{ kind: 'file', path: uri }]);
    if (!image && /^(?:app|plugin):\/\/[^\s<>"']+$/i.test(uri)) return reference(raw, [{ kind: 'mention', uri, label }]);
    return raw;
  });
  masked = masked.replace(/\$\$([\s\S]{1,8192}?)\$\$|\\\[([\s\S]{1,8192}?)\\\]|\\\(([^\n]{1,8192}?)\\\)|\$(?![\s\d$])([^$\n]{1,8192}?)\$/g,
    (raw: string, a: string, b: string, c: string, d: string, at: number) => {
      if ((/\\+$/.exec(masked.slice(0, at))?.[0].length ?? 0) % 2 || (d !== undefined && /\s$/.test(d))) return raw;
      return token(raw, () => {
        const span = document.createElement('span');
        span.className = 'th-math' + (a !== undefined || b !== undefined ? ' th-math--display' : '');
        span.dataset.source = a ?? b ?? c ?? d;
        span.textContent = raw;
        span.title = span.dataset.source!;
        return span;
      });
    });
  const frag = markdown(masked);
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(frag, 4);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const pattern = new RegExp(`${prefix}(\\d+)\ue001`, 'g');
  for (const node of nodes) {
    const parts: Array<string | Node> = [];
    let at = 0;
    for (const m of node.data.matchAll(pattern)) {
      const item = items[Number(m[1])];
      if (!item) continue;
      parts.push(node.data.slice(at, m.index), node.parentElement?.closest('pre, code, a, .th-md__pathlink') ? item.raw : item.node());
      at = m.index + m[0].length;
    }
    if (parts.length) node.replaceWith(...parts, node.data.slice(at));
  }
  for (const code of frag.querySelectorAll<HTMLElement>('pre > code.language-mermaid')) {
    const pre = code.parentElement!;
    const box = document.createElement('div'); box.className = 'th-mermaid';
    const output = document.createElement('div'); output.className = 'th-mermaid__diagram';
    const source = document.createElement('details'); source.open = true;
    const summary = document.createElement('summary'); summary.textContent = t('rich.sourceCode');
    pre.replaceWith(box); source.append(summary, pre); box.append(output, source);
  }
  return frag;
}

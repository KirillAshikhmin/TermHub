// Маркер Codex — данные, не HTML. Подмена до markdown сохраняет пробелы,
// подчёркивания и кавычки пути; примеры внутри кода возвращаются дословно.
export interface VisualizationRef {
  path: string;
  mode: 'normal' | 'wide';
}

function parse(json: string): VisualizationRef | null {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object') return null;
    const { path, mode } = value as { path?: unknown; mode?: unknown };
    if (typeof path !== 'string' || path.length > 4096 || !path.startsWith('/') || path.startsWith('//') ||
        !/\.html?$/i.test(path) || /[\u0000-\u001f\u007f]/.test(path) || path.split('/').includes('..')) return null;
    if (mode !== undefined && mode !== 'wide' && mode !== 'normal') return null;
    return { path, mode: mode === 'wide' ? 'wide' : 'normal' };
  } catch {
    return null;
  }
}

export function renderVisualizationMarkers(
  text: string,
  markdown: (text: string) => DocumentFragment,
  render: (ref: VisualizationRef) => HTMLElement,
): DocumentFragment {
  let prefix = '\ue000THVIS';
  while (text.includes(prefix)) prefix += 'X';
  const refs: Array<{ raw: string; ref: VisualizationRef }> = [];
  const masked = text.replace(/visualize([^]*)/g, (raw: string, json: string) => {
    const ref = parse(json);
    if (!ref) return raw;
    const index = refs.push({ raw, ref }) - 1;
    return `${prefix}${index}\ue001`;
  });
  const frag = markdown(masked);
  const walker = document.createTreeWalker(frag, 4 /* SHOW_TEXT */);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  const pattern = new RegExp(`${prefix}(\\d+)\ue001`, 'g');
  for (const node of nodes) {
    const parts: Array<string | HTMLElement> = [];
    let at = 0;
    for (const match of node.data.matchAll(pattern)) {
      const item = refs[Number(match[1])];
      if (!item) continue;
      parts.push(node.data.slice(at, match.index));
      parts.push(node.parentElement?.closest('pre, code, a, .th-md__pathlink') ? item.raw : render(item.ref));
      at = match.index + match[0].length;
    }
    if (parts.length) node.replaceWith(...parts, node.data.slice(at));
  }
  return frag;
}

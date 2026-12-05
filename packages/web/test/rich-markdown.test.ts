// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { renderChatMarkdown } from '../src/chat-render';
import { renderMarkdown } from '../src/markdown';

afterEach(() => document.body.replaceChildren());

function view(text: string) {
  const refs: Record<string, unknown>[] = [];
  const host = document.createElement('div');
  host.append(renderChatMarkdown(text, null, undefined, (ref) => {
    refs.push(ref);
    const node = document.createElement('span');
    node.className = 'test-reference';
    node.textContent = ref.kind;
    return node;
  }));
  return { host, refs };
}

describe('rich chat markers', () => {
  it('keeps Unicode paths and document locators intact', () => {
    const { host, refs } = view('Готово :codex-file-citation{path="/work/Мой отчёт.xlsx" purpose="output" artifact_kind="workbook" sheet="Доходы" range="C27"}');
    expect(refs).toEqual([{ kind: 'file', path: '/work/Мой отчёт.xlsx', purpose: 'output', artifactKind: 'workbook', sheet: 'Доходы', range: 'C27' }]);
    expect(host.textContent).toBe('Готово file');
  });

  it('turns source tokens into individual resolvable references', () => {
    const { refs } = view('Ответ. citeturn0search0turn1view2');
    expect(refs).toEqual([{ kind: 'source', id: 'turn0search0' }, { kind: 'source', id: 'turn1view2' }]);
  });

  it('recognizes application and plugin mentions without making script URLs clickable', () => {
    const { refs, host } = view('[Таблицы](app://sheets-1) и [Поиск](plugin://search) [bad](javascript:alert(1))');
    expect(refs).toEqual([{ kind: 'mention', uri: 'app://sheets-1', label: 'Таблицы' }, { kind: 'mention', uri: 'plugin://search', label: 'Поиск' }]);
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('leaves markers and formula delimiters in code literal', async () => {
    const marker = ':codex-file-citation{path="/work/a.docx" purpose="output"}';
    const { host, refs } = view('`' + marker + '`\n\n```txt\n$x^2$ citeturn0search0\n```');
    await new Promise((r) => setTimeout(r, 50));
    expect(refs).toEqual([]);
    expect(host.querySelector('code')?.textContent).toBe(marker);
    expect(host.querySelector('pre code')?.textContent).toContain('$x^2$ citeturn0search0');
    expect(host.querySelector('.th-math')).toBeNull();
  });

  it('keeps invalid and incomplete references readable', () => {
    const text = ':codex-file-citation{path="javascript:alert(1)"} :codex-file-citation{path="/unfinished';
    const { refs, host } = view(text);
    expect(refs).toEqual([]);
    expect(host.textContent).toBe(text);
  });

  it('marks inline and display math without interpreting currency', () => {
    const { host } = view(String.raw`Цена $5 и $10. Формула $x^2 + y^2$ и \(\alpha\).

$$\frac{1}{2}$$

\[\sum_{i=1}^n i\]`);
    expect([...host.querySelectorAll<HTMLElement>('.th-math')].map((node) => node.dataset.source)).toEqual(['x^2 + y^2', '\\alpha', '\\frac{1}{2}', '\\sum_{i=1}^n i']);
    expect(host.textContent).toContain('Цена $5 и $10.');
    expect(host.querySelectorAll('.th-math--display')).toHaveLength(2);
  });

  it('retains Mermaid source while creating a diagram slot', () => {
    const { host } = view('```mermaid\nflowchart LR\n A --> B\n```');
    expect(host.querySelector('.th-mermaid')).not.toBeNull();
    expect(host.querySelector('pre code')?.textContent).toContain('A --> B');
  });
});

describe('Markdown notes and tasks', () => {
  it('resolves reference links and footnotes within one message', () => {
    const host = document.createElement('div');
    host.append(renderMarkdown('См. [документацию][api] и пояснение[^one].\n\n[api]: https://example.org/api\n[^one]: **Точное** пояснение.'));
    expect(host.querySelector('a[href="https://example.org/api"]')?.textContent).toBe('документацию');
    const note = host.querySelector<HTMLElement>('.th-md__footnotes li')!;
    expect(note?.textContent).toContain('Точное пояснение.');
    expect(host.querySelector('.th-md__footnote-ref')?.getAttribute('href')).toBe(`#${note.id}`);
    expect(host.querySelector('.th-md__footnotes strong')?.textContent).toBe('Точное');
  });

  it('isolates footnote IDs across messages and keeps definitions inside fences', () => {
    const first = document.createElement('div');
    const second = document.createElement('div');
    const text = 'Text[^a]\n\n[^a]: note';
    first.append(renderMarkdown(text)); second.append(renderMarkdown(text));
    expect(first.querySelector('.th-md__footnotes li')?.id).not.toBe(second.querySelector('.th-md__footnotes li')?.id);
    const code = document.createElement('div');
    code.append(renderMarkdown('```md\n[^a]: literal\n```'));
    expect(code.querySelector('pre code')?.textContent).toContain('[^a]: literal');
    expect(code.querySelector('.th-md__footnotes')).toBeNull();
  });

  it('shows task completion as read-only checked controls', () => {
    const host = document.createElement('div');
    host.append(renderMarkdown('- [x] Done\n- [ ] Pending'));
    expect([...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].map((node) => [node.checked, node.disabled])).toEqual([[true, true], [false, true]]);
    expect(host.textContent).toBe('DonePending');
  });
});

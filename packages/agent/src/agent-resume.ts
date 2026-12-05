// Карточка доступна только для меню с известной строкой выбора и подвалом.
import { isResumeQuery } from '@termhub/protocol/chat';
import type { AgentId, ResumeEntry, ScreenResume } from '@termhub/protocol/chat';

const MAX_ROWS = 200;
const MAX_ROW_LENGTH = 1024;
const CODEX_TITLE = /^Resume a previous session$/;
const CLAUDE_TITLE = /^Resume session(?: \((\d{1,6}) of (\d{1,6})\))?$/;
const CODEX_STATUS = /^─+ (\d{1,6}) \/ (\d{1,6}) · \d{1,3}% ─+$/;
const CODEX_ROW = /^ {2}([› ]) (\d{1,6}[smhdwMy] ago|just now) {2,}(\S.*)$/;
const CLAUDE_META = /^(?:(?:\d+ (?:seconds?|minutes?|hours?|days?|weeks?|months?|years?) ago|just now|yesterday)(?: · \S.*)?)$/i;

export interface ResumeSnapshot {
  menu: Omit<ScreenResume, 'stamp'>;
  settings: string;
  groups: string[];
  first: number;
  total: number;
}

type ScreenLine = { text: string; raw: string };
type Row = Omit<ResumeEntry, 'key'>;

export function readResume(lines: readonly ScreenLine[], last: number, agent: AgentId): ResumeSnapshot | 'unknown-layout' | undefined {
  const title = agent === 'codex' ? CODEX_TITLE : CLAUDE_TITLE;
  // Заголовок может встретиться в переписке. Меню подтверждается подвалом.
  const bottom = lines.slice(Math.max(0, last - 7), last + 1).map((row) => row.text.trim()).join(' ');
  if (agent === 'codex' ? !/enter resume\b/.test(bottom) : !/Esc to (?:close|clear)$/.test(bottom)) return;
  const tail = lines.slice(Math.max(0, last - MAX_ROWS + 1), last + 1);
  const at = lastMatch(tail, title);
  if (at < 0) return;
  const section = tail.slice(at);
  if (section.some((line) => line.text.length > MAX_ROW_LENGTH)) return 'unknown-layout';
  return (agent === 'codex' ? codex(section) : claude(section)) ?? 'unknown-layout';
}

function lastMatch(lines: readonly ScreenLine[], sign: RegExp): number {
  for (let index = lines.length - 1; index >= 0; index--) {
    if (sign.test(lines[index]!.text.trim())) return index;
  }
  return -1;
}

function codex(lines: readonly ScreenLine[]): ResumeSnapshot | undefined {
  const statusAt = lastMatch(lines, CODEX_STATUS);
  if (statusAt < 5) return;
  const counter = CODEX_STATUS.exec(lines[statusAt]!.text.trim())!;
  const footer = lines.slice(statusAt + 1).map((line) => line.text.trim()).join(' ').replace(/ +/g, ' ').trim();
  const controls = /^enter resume (?:⌃a (?:archive|unarchive) )?esc (exit|clear search) ⌃c exit tab focus(?: sort\/filter ←\/→ change option)? ⌃o (?:comfortable view|comfy) ⌃t (?:transcript|preview) ⌃e (?:expand|exp) ↑\/↓ browse$/.exec(footer);
  const filters = lines[2];
  if (!controls || !filters?.text.trim().startsWith('Filter:')) return;
  const search = lines[4]?.text.trim();
  if (!search || (search !== 'Type to search' && !search.startsWith('Search: '))) return;
  const query = search === 'Type to search' ? '' : search.slice('Search: '.length);
  const canClear = controls[1] === 'clear search';
  if (!isResumeQuery(query) || canClear !== Boolean(query)) return;
  const rows: Row[] = [];
  for (const { text } of lines.slice(5, statusAt)) {
    if (!text.trim() || /^\s*(?:[↑↓] more|No results for your search|No sessions found)\s*$/.test(text)) continue;
    const row = CODEX_ROW.exec(text);
    if (!row) return;
    rows.push({ label: row[3]!.trimEnd(), meta: row[2]!, ...(row[1] === '›' ? { selected: true } : {}) });
  }
  return snapshot(rows, query, canClear, filters.raw, [], Number(counter[1]), Number(counter[2]));
}

function claude(lines: readonly ScreenLine[]): ResumeSnapshot | undefined {
  const title = CLAUDE_TITLE.exec(lines[0]!.text.trim())!;
  const footerAt = lines.findIndex((line, index) => index > 3 && /^\s*(?:Ctrl\+A to |Type to search · )/.test(line.text));
  if (footerAt < 0) return;
  const footer = lines.slice(footerAt).map((line) => line.text.trim()).join(' ').replace(/\s+/gu, ' ');
  const canClear = footer === 'Type to search · Esc to clear' || footer === 'Type to search · Enter to select · Esc to clear';
  const browsing = /^Ctrl\+A to (show all projects|show current project) · Ctrl\+B to (only show current branch|show all branches) · Space to preview · Ctrl\+R to rename · Type to search(?: · Enter to resume)? · Esc to close$/.exec(footer);
  if (!canClear && !browsing) return;
  const settings = browsing ? `${browsing[1]} · ${browsing[2]}` : '';
  if (!/^\s*╭─+╮$/.test(lines[1]!.text) || !/^\s*╰─+╯$/.test(lines[3]!.text)) return;
  const search = /^\s*│ ⌕ (.*?)\s*│$/.exec(lines[2]!.text);
  if (!search) return;
  const query = search[1] === 'Search…' ? '' : search[1]!;
  if (!isResumeQuery(query)) return;
  const body = lines.slice(4, footerAt).map((line) => line.text).filter((line) => line.trim());
  if (body.length === 1 && (body[0]!.trim() === `No sessions match "${query}".` || body[0]!.trim() === 'No sessions found.')) {
    return snapshot([], query, canClear, settings, [], 0, 0);
  }

  const rows: Row[] = [];
  const groups: string[] = [];
  let group = '';
  let hiddenAbove = 0;
  let hiddenBelow = 0;
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index]!;
    const overflow = /^ {4}([↑↓]) (\d{1,6}) more$/.exec(line);
    if (overflow) {
      if (overflow[1] === '↑') hiddenAbove = Number(overflow[2]);
      else hiddenBelow = Number(overflow[2]);
      continue;
    }
    const row = /^ {2}([❯ ]) (\S.*)$/.exec(line);
    if (!row) return;
    const meta = body[index + 1]?.match(/^ {4}(\S.*)$/)?.[1];
    if (meta && CLAUDE_META.test(meta)) {
      rows.push({ label: row[2]!, meta, ...(row[1] === '❯' ? { selected: true } : {}) });
      groups.push(group);
      index += 1;
    } else {
      if (row[1] === '❯' || CLAUDE_META.test(row[2]!)) return;
      group = row[2]!;
    }
  }
  const selected = rows.findIndex((row) => row.selected);
  const total = title[2] ? Number(title[2]) : hiddenAbove + rows.length + hiddenBelow;
  const position = title[1] ? Number(title[1]) : hiddenAbove + selected + 1;
  return snapshot(rows, query, canClear, settings, groups, position, total, Boolean(title[1]));
}

function snapshot(
  rows: Row[], query: string, canClear: boolean, settings: string, groups: string[],
  position: number, total: number, showSummary = true,
): ResumeSnapshot | undefined {
  const selected = rows.findIndex((row) => row.selected);
  if (rows.length ? selected < 0 || rows.filter((row) => row.selected).length !== 1 : total !== 0 || position !== 0) return;
  const first = rows.length ? position - selected : 1;
  if (rows.length && (first < 1 || first + rows.length - 1 > total)) return;
  if (new Set(rows.map((row) => JSON.stringify([row.label, row.meta]))).size !== rows.length) return;
  const entries = rows.map((row, index) => ({ ...row, key: String(first + index) }));
  const menu = {
    query, canClear, entries,
    canMoveUp: position > 1,
    canMoveDown: position > 0 && position < total,
    ...(showSummary ? { summary: `${position} / ${total}` } : {}),
  };
  return { menu, settings, groups, first, total };
}

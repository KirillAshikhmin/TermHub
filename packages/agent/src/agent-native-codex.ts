import type { NativeCommand, NativeEntry } from '@termhub/protocol/chat';
import type { NativeSnapshot } from './agent-native.js';

const ENTER = '\r';
const ESC = '\x1b';
const ARROWS = { up: '\x1b[A', down: '\x1b[B' };
const SELECT = 'enter select · esc back';
const RATE_LIMIT = 'Approaching rate limits';
const EFFORT = 'enter default · s session · esc back';
const AGENTS = '? help  esc back  ↑/↓ move  enter open  n new';
const STATUS_TABS = '←/→ tabs · ↑/↓/j/k select · c copy all · u usage settings · esc close';
const OPTION = /^\s*(›)?\s*(\d{1,3})\.\s+(.+)$/;

/** Замеры 0.167.0, 0.172.0 и 0.179.0. Неизвестный заголовок/подвал не получает клавиш. */
export function readCodexNative(lines: string[], raw?: readonly string[]): NativeSnapshot | undefined {
  if (lines[0]?.trim().startsWith('Agent command center')) return agents(lines, raw);
  const footer = lines.at(-1)?.trim();
  if (footer === STATUS_TABS) {
    const header = lastIndex(lines, line => /^>_ Session status\s+v\d+\.\d+\.\d+$/.test(line.trim()));
    if (header < 0) return;
    const body = lines.slice(header + 1, -1).join('\n').trim();
    if (!/^Overview +Configuration +Session *\n/.test(body) || !/^\s*(?:Model|Account|Session):\s+\S/m.test(body)) return;
    return {
      menu: { id: 'status', command: 'status', title: 'Session status', body, entries: [], controls: [
        { id: 'left', label: 'Previous tab' }, { id: 'right', label: 'Next tab' }, { id: 'back', label: 'Close' },
      ] },
      keys: { left: '\x1b[D', right: '\x1b[C', back: ESC },
    };
  }
  if (footer !== SELECT && footer !== EFFORT) return;
  const at = lastIndex(lines, (line) => line.trim() === RATE_LIMIT
    || /^(?:Select Model and Effort|Select Reasoning Level for .+|Advanced Reasoning|Update Model Permissions|Enable full access\?)$/.test(line.trim()));
  if (at < 0) return;
  const title = lines[at]!.trim();
  const fullAccess = title === 'Enable full access?';
  // Подтверждение Full Access рисуется поверх composer: слева остаётся старый экран.
  const inset = fullAccess ? Math.max(0, lines[at]!.search(/\S/) - 2) : 0;
  const content = lines.slice(at + 1, -1).map((line) => line.slice(inset));
  const first = content.findIndex((line) => OPTION.test(line));
  if (first < 0) return;
  // В 0.179 видна только часть списка моделей. Стрелки занимают отдельные
  // строки, номера остаются сквозными даже после прокрутки.
  const models = title === 'Select Model and Effort';
  const above = models && content[first - 1]?.trim() === '↑';
  const below = models && content.at(-1)?.trim() === '↓';
  const entries = numbered(content.slice(first, below ? -1 : undefined), above);
  if (!entries) return;
  const body = content.slice(0, above ? first - 1 : first).map((line) => line.trim()).join('\n').trim();
  const advanced = title === 'Advanced Reasoning';
  const effort = title.startsWith('Select Reasoning Level for ');
  const permissions = title === 'Update Model Permissions' || fullAccess;
  if (advanced && (body !== '⚠ Consumes usage limits faster' || footer !== EFFORT)) return;
  if (fullAccess && (!body.startsWith('When Codex runs with full access,') || !body.includes('risk of data loss, leaks, or unexpected behavior.'))) return;
  if (title === RATE_LIMIT) {
    const offer = /^(Switch to .+) for lower credit usage\?$/.exec(body.replace(/\s+/g, ' '));
    if (!offer || entries.length !== 3 || entries[0]!.label !== offer[1] ||
      entries[1]!.label !== 'Keep current model' || entries[2]!.label !== 'Keep current model (never show again)') return;
  } else if (!advanced && !fullAccess && body) return;
  if (!advanced && !effort && footer !== SELECT) return;
  if (effort && footer === SELECT && !entries.some((entry) => entry.selected && entry.label === 'More reasoning…')) return;
  if (fullAccess && (entries.length !== 2 || entries[0]!.label !== 'Yes, continue anyway' || entries[1]!.label !== 'Cancel')) return;

  const command = permissions ? 'permissions' : 'model';
  const id = title === RATE_LIMIT ? 'model-rate-limit'
    : fullAccess ? 'permissions-full-access' : advanced ? 'model-effort-advanced' : effort ? 'model-effort' : command;
  const keys: Record<string, string> = { confirm: ENTER };
  const controls: NativeSnapshot['menu']['controls'] = [{
    id: 'confirm', label: footer === EFFORT ? 'Set as default' : 'Select',
    ...(fullAccess && entries[0]!.selected ? { dangerous: true } : {}),
  }];
  if (footer === EFFORT) {
    keys.session = 's';
    controls.push({ id: 'session', label: 'Use for this session' });
  }
  keys.back = ESC;
  controls.push({ id: 'back', label: 'Back' });
  return {
    menu: { id, command, title, ...(body ? { body } : {}), entries, controls, canMove: true },
    keys, navigation: ARROWS,
  };
}

function numbered(lines: string[], scrolled = false): NativeEntry[] | undefined {
  const entries: NativeEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = OPTION.exec(line);
    if (match) {
      const previous = entries.at(-1);
      const number = Number(match[2]);
      if (previous && number !== Number(previous.key) + 1) return;
      if (!previous && (scrolled ? number <= 1 : number !== 1)) return;
      const [label, ...hint] = match[3]!.split(/ {2,}/);
      entries.push({ key: match[2]!, label: label!, ...(hint.length ? { hint: hint.join(' ') } : {}), ...(match[1] ? { selected: true } : {}) });
    } else if (entries.length && /^\s{6,}\S/.test(line)) {
      const previous = entries.at(-1)!;
      previous.hint = [previous.hint, line.trim()].filter(Boolean).join(' ');
    } else return;
  }
  return entries.length && entries.filter((entry) => entry.selected).length === 1 ? entries : undefined;
}

function lastIndex(lines: readonly string[], test: (line: string) => boolean): number {
  for (let at = lines.length - 1; at >= 0; at--) if (test(lines[at]!)) return at;
  return -1;
}

function agents(lines: string[], raw?: readonly string[]): NativeSnapshot | undefined {
  const heading = /^Agent command center\s+Group: (Project)\s+⌃?g$/.exec(lines[0]!.trim());
  if (!heading || !/^All \d+\s+Needs you \d+\s+Working \d+\s+Ready \d+\s+Inactive \d+\s+tab\/⇧tab filter$/.test(lines[1]?.trim() ?? '')) return;
  // Названия фильтров остаются одинаковыми; выбранный выделен bold+underline.
  const filters = [...(raw?.[1] ?? '').matchAll(/\x1b\[1;4m\s*(All|Needs you|Working|Ready|Inactive) \d+\s*\x1b\[0m/g)];
  if (filters.length !== 1) return;
  const filter = filters[0]![1]!;
  const scope = `${heading[1]}:${filter}`;
  const summary = lines[1]!.split('tab/⇧tab')[0]!.trim();
  const footer = lines.at(-1)?.trim();
  if (footer === 'esc back' && lines[3]?.trim() === 'Task shortcuts') {
    return {
      menu: { id: 'agents-help', command: 'tasks', title: 'Agent command center', body: lines.slice(3, -1).join('\n').trim(), entries: [], controls: [{ id: 'back', label: 'Back' }] },
      keys: { back: ESC }, scope,
    };
  }
  if (footer !== AGENTS && footer !== '? help · esc back · ↑/↓ move · enter open · n new') return;
  const entries: NativeEntry[] = [];
  const details: string[] = [];
  let empty = false;
  let table = false;
  for (const line of lines.slice(3, -1)) {
    if (!line.trim()) continue;
    const parts = line.split('│');
    if (parts.length !== 2) return;
    const left = parts[0]!.trim();
    const right = parts[1]!.trim();
    if (/^Tasks\s+Status\s+Updated$/.test(left) && right === 'Task details') {
      table = true;
      continue;
    }
    details.push(right);
    if (left === 'No matching tasks') { empty = true; continue; }
    const columns = left.split(/ {2,}/);
    if (columns.length < 3) continue;
    const updated = columns.pop()!;
    const status = columns.pop()!;
    const task = /^(›\s+)?([^\p{L}\p{N}\s/\\])\s+(.+)$/u.exec(columns.join('  '));
    if (!task || !/^(?:now|\d+[smhdw] ago)$/.test(updated)) return;
    entries.push({ key: String(entries.length + 1), label: task[3]!, hint: status, ...(task[1] ? { selected: true } : {}) });
  }
  if (entries.length ? !table || empty || entries.filter((entry) => entry.selected).length !== 1 : !empty) return;
  const body = [`Group: ${heading[1]}`, `Filter: ${filter}`, summary, '', empty ? 'No matching tasks' : 'Task details', details.join('\n').trim()].filter((part, index) => part || index === 3).join('\n').trim();
  const controls: NativeSnapshot['menu']['controls'] = [];
  const keys: Record<string, string> = {};
  if (entries.length) {
    controls.push({ id: 'confirm', label: 'Open task' });
    keys.confirm = ENTER;
  }
  controls.push({ id: 'tab', label: 'Next filter' }, { id: 'shift-tab', label: 'Previous filter' }, { id: 'help', label: 'Help' }, { id: 'back', label: 'Back' });
  Object.assign(keys, { tab: '\t', 'shift-tab': '\x1b[Z', help: '?', back: ESC });
  return {
    menu: { id: 'agents', command: 'tasks', title: 'Agent command center', body, entries, controls, ...(entries.length ? { canMove: true } : {}) },
    keys, ...(entries.length ? { navigation: ARROWS } : {}), scope, historyChanged: true,
  };
}

/** Встроенные отчёты заканчиваются перед полем ввода вместе с его рамкой и подсказкой. */
export function readCodexReport(lines: string[], command: NativeCommand): NativeSnapshot | undefined {
  const composer = lastIndex(lines, (line) => /^›(?: |$)/.test(line));
  let end = composer;
  if (/^─{8,}$/.test(lines[end - 1] ?? '') && lines[end - 1] === lines[end + 1]) end--;
  while (end > 0 && !lines[end - 1]!.trim()) end--;
  if (/^Local\s+⌃x b cycle$/.test(lines[end - 1]?.trim() ?? '')) end--;
  if (command === 'new') {
    if (composer < 0 || !/^›(?: Ask Codex to do anything)?$/.test(lines[composer]!)) return;
    const blocks = lines.slice(0, end).join('\n').trim().split(/\n\s*\n/);
    const header = blocks.shift()?.split('\n').map((line) => line.trim());
    if (header?.length !== 2 || !/^>_ OpenAI Codex \(v\d+(?:\.\d+)+\)$/.test(header[0]!) ||
        !/^(?:\/|~\/|[A-Za-z]:\\)/.test(header[1]!) || blocks.length > 1 || (blocks[0] && !/^\s*Tip: \S/.test(blocks[0]))) return;
    return { menu: { id: 'new-report', command, title: 'New conversation', entries: [], controls: [], report: true }, keys: {} };
  }
  if (command === 'fork') {
    let confirmation = end - 1;
    while (confirmation >= 0 && !lines[confirmation]!.trim()) confirmation--;
    if (lines[confirmation]?.trim() !== '• Fork created. You can continue here.') return;
    const origin = lastIndex(lines.slice(0, confirmation), (line) => /^• Thread forked from .+ \([0-9a-f-]{36}\)$/.test(line.trim()));
    const body = [origin >= 0 ? lines[origin]!.trim() : '', lines[confirmation]!.trim()].filter(Boolean).join('\n\n');
    return { menu: { id: 'fork-report', command, title: 'Fork created', body, entries: [], controls: [], report: true }, keys: {} };
  }
  if (command !== 'status' && command !== 'mcp') return;
  const marker = lastIndex(lines, (line) => line.trim() === `/${command}`);
  if (marker < 0 || end <= marker) return;
  const content = lines.slice(marker + 1, end);
  if (content.some((line) => /^(?:›|•|\/\w)/.test(line))) return;
  const body = content.join('\n').trim();
  if (command === 'status') {
    if (!/^>_ OpenAI Codex \(v\d+(?:\.\d+)+\)\n/.test(body) || !/^\s+Model:\s+\S/m.test(body) || !/^\s+Permissions:\s+\S/m.test(body) || !/^\s+Session:\s+\S/m.test(body)) return;
  } else if (!/^🔌\s+MCP Tools(?:\n|$)/.test(body)) return;
  return {
    menu: { id: `${command}-report`, command, title: command === 'status' ? 'Status' : 'MCP Tools', body, entries: [], controls: [], report: true },
    keys: {},
  };
}

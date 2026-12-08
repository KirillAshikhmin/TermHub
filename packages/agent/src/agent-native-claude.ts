import type { NativeCommand, NativeEntry } from '@termhub/protocol/chat';
import type { NativeSnapshot } from './agent-native.js';

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const ESC = '\x1b';
const ENTER = '\r';
const PERMISSION_TABS = ['Recently blocked', 'Allow', 'Ask', 'Deny', 'Auto mode', 'Workspace'];
const SETTINGS_TABS = ['Status', 'Config', 'Usage', 'Stats'];
const EDIT = { end: '\x05', clear: '\x15' };

function lastIndex(lines: readonly string[], match: (line: string) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (match(lines[i]!)) return i;
  return -1;
}

function snapshot(command: NativeSnapshot['menu']['command'], id: string, title: string, body: string[] = [], entries: NativeEntry[] = []): NativeSnapshot {
  return { menu: { command, id, title, body: body.join('\n').trim(), entries, controls: [] }, keys: {} };
}

function control(value: NativeSnapshot, id: string, label: string, key: string, dangerous = false): void {
  value.keys[id] = key;
  value.menu.controls.push({ id, label, ...(dangerous ? { dangerous: true } : {}) });
}

function navigate(value: NativeSnapshot): void {
  value.navigation = { up: UP, down: DOWN };
  value.menu.canMove = true;
}

function validRows(rows: NativeEntry[]): boolean {
  return rows.length > 0 && rows.filter((row) => row.selected).length === 1 &&
    new Set(rows.map((row) => row.key)).size === rows.length;
}

/** Нумерация — лишь подпись. Цифры в этих меню не отправляем. */
function numbered(lines: string[], more = false): NativeEntry[] | undefined {
  const rows: NativeEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = /^\s*(❯\s*)?(\d{1,3})\.\s+(.+)$/.exec(line);
    if (row) {
      const [label, ...hint] = row[3]!.split(/ {2,}/);
      rows.push({ key: row[2]!, label: label!, ...(hint.length ? { hint: hint.join(' ') } : {}), ...(row[1] ? { selected: true } : {}) });
    } else if (more && /^\s*(?:❯\s*)?▸\s+More models\s*$/.test(line)) {
      rows.push({ key: 'more', label: 'More models', ...(line.includes('❯') ? { selected: true } : {}) });
    } else if (rows.length && /^\s{6,}\S/.test(line)) {
      const last = rows.at(-1)!;
      last.hint = [last.hint, line.trim()].filter(Boolean).join(' ');
    } else return;
  }
  return validRows(rows) ? rows : undefined;
}

/** Строки списка начинаются в одной колонке; более глубокий отступ — пояснение. */
function listRows(lines: string[], earlier = false): NativeEntry[] | undefined {
  const pointer = lines.find((line) => /^\s*❯\s+\S/.test(line));
  if (!pointer) return;
  const column = pointer.indexOf('❯');
  const rows: NativeEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const selected = line.slice(column, column + 1) === '❯';
    const indent = line.length - line.trimStart().length;
    if (selected || indent === column + 2 || (earlier && /^Earlier in this session \(\d+\)$/.test(line.trim()))) {
      const text = selected ? line.slice(column + 1).trim() : line.trim();
      const [label, ...hint] = text.split(/ {2,}/);
      rows.push({ key: String(rows.length + 1), label: label!, ...(hint.length ? { hint: hint.join(' ') } : {}), ...(selected ? { selected: true } : {}) });
    } else if (rows.length && indent > column + 2) {
      const last = rows.at(-1)!;
      last.hint = [last.hint, line.trim()].filter(Boolean).join(' ');
    } else return;
  }
  return validRows(rows) ? rows : undefined;
}

function selectedTab(raw: readonly string[] | undefined, heading: string, allowed: string[]): string | undefined {
  const line = raw?.[lastIndex(raw, (row) => row.includes(heading))];
  if (!line) return;
  const inverse = /\x1b\[7m([^\x1b]+)\x1b\[(?:0|27)m/.exec(line)?.[1]?.trim();
  return inverse && allowed.includes(inverse) ? inverse : undefined;
}

function tabs(value: NativeSnapshot): void {
  control(value, 'tab-previous', 'Previous tab', LEFT);
  control(value, 'tab-next', 'Next tab', RIGHT);
}

function field(lines: string[], search = false): string | undefined {
  const border = lines.findIndex((line) => /^\s*╭─+╮$/.test(line));
  if (border < 0 || !/^\s*╰─+╯$/.test(lines[border + 2] ?? '')) return;
  const value = /^\s*│ (.*)│$/.exec(lines[border + 1] ?? '')?.[1]?.trimEnd();
  if (value === undefined) return;
  if (!search) return value;
  if (!value.startsWith('⌕ ')) return;
  return value.slice(2) === 'Search…' ? '' : value.slice(2);
}

function model(lines: string[], title: string, footer: string): NativeSnapshot | undefined {
  if (title === 'Switch model?') {
    const first = lines.findIndex((line) => /^\s*❯?\s*1\./.test(line));
    const entries = first >= 0 ? numbered(lines.slice(first)) : undefined;
    if (!entries || entries.length !== 2 || !entries[0]!.label.startsWith('Yes, switch to ') || entries[1]!.label !== 'No, go back' ||
        !lines.some((line) => line.includes('This conversation is cached for the current model.'))) return;
    const value = snapshot('model', 'model-confirm', title, lines.slice(1, first), entries);
    navigate(value);
    control(value, 'confirm', 'Confirm', ENTER);
    control(value, 'back', 'Back', ESC);
    return value;
  }
  if (title !== 'Select model' || !/^(?:s to use this session only · Enter to save|Enter to set as default · s to use this session only) · Esc to cancel$/.test(footer)) return;
  const first = lines.findIndex((line) => /^\s*❯?\s*1\./.test(line));
  const effort = lines.findIndex((line) => /effort.*←\/→ to adjust$/.test(line));
  const end = effort < 0 ? lines.length - 1 : effort;
  const entries = first >= 0 ? numbered(lines.slice(first, end), true) : undefined;
  if (!entries) return;
  const value = snapshot('model', 'model', title, [...lines.slice(1, first), ...(effort < 0 ? [] : [lines[effort]!])], entries);
  navigate(value);
  control(value, 'session', 'Use for this session', 's');
  control(value, 'confirm', 'Save as default', ENTER);
  if (effort >= 0) {
    control(value, 'effort-down', 'Lower effort', LEFT);
    control(value, 'effort-up', 'Higher effort', RIGHT);
  }
  control(value, 'back', 'Cancel', ESC);
  return value;
}

function permissions(lines: string[], title: string, footer: string, raw?: readonly string[]): NativeSnapshot | undefined {
  if (/^Add (allow|ask|deny) permission rule$/.test(title)) {
    if (footer === 'Enter to continue · Esc to cancel' && lines.some((line) => line.trim() === 'Rule')) {
      const text = field(lines);
      if (text === undefined) return;
      const value = snapshot('permissions', 'permissions-add', title, lines.slice(1, -1));
      value.menu.input = { label: 'Rule', value: text, placeholder: 'WebFetch or Bash(ls *)' };
      value.input = EDIT;
      control(value, 'confirm', 'Continue', ENTER);
      control(value, 'back', 'Cancel', ESC);
      return value;
    }
    if (footer !== '↑/↓ to navigate · Enter to select · Esc to cancel' || !lines.some((line) => line.trim() === 'Where should this rule be saved?')) return;
    const first = lines.findIndex((line) => /^\s*❯?\s*1\./.test(line));
    const entries = first < 0 ? undefined : numbered(lines.slice(first, -1));
    if (!entries || entries.length !== 3 || entries[0]!.label !== 'Project settings (local)' || entries[2]!.label !== 'User settings') return;
    const value = snapshot('permissions', 'permissions-scope', title, lines.slice(1, first), entries);
    navigate(value);
    control(value, 'confirm', 'Save rule', ENTER);
    control(value, 'back', 'Cancel', ESC);
    return value;
  }
  if (/^Delete (allow|ask|deny) rule\?$/.test(title)) {
    if (footer !== 'Enter to confirm · Esc to cancel' || !lines.some((line) => line.trim() === 'Claude Code stops applying this rule.')) return;
    const first = lines.findIndex((line) => line.trim().replace(/^❯\s*/, '') === 'Yes, delete');
    const entries = first >= 0 ? listRows(lines.slice(first, -1)) : undefined;
    if (!entries || entries.length !== 2 || entries[1]!.label !== 'No, cancel') return;
    const value = snapshot('permissions', 'permissions-delete', title, lines.slice(1, first), entries);
    navigate(value);
    control(value, 'confirm', 'Confirm', ENTER, entries[0]!.selected);
    control(value, 'back', 'Cancel', ESC);
    return value;
  }
  if (!/^Permissions\s+Recently blocked\s+Allow\s+Ask\s+Deny\s+Auto mode\s+Workspace$/.test(title)) return;
  const tab = selectedTab(raw, 'Permissions', PERMISSION_TABS);
  if (!tab) return;
  const searching = /^↓ to navigate · Esc to (?:clear|go back)$/.test(footer);
  if (!searching && !/^(?:↓ to navigate · |↑\/↓ to navigate · )?←\/→ to switch(?: · \/ to search)?(?: · Enter to select)? · Esc to close$/.test(footer)) return;
  const value = snapshot('permissions', `permissions-${tab.toLowerCase().replaceAll(' ', '-')}`, `Permissions · ${tab}`, lines.slice(1, -1));
  const boxEnd = lines.findIndex((line) => /^\s*╰─+╯$/.test(line));
  const first = boxEnd < 0 ? lines.findIndex((line) => /^\s*❯\s+/.test(line)) : boxEnd + 1;
  if (first >= 0) {
    const entries = listRows(lines.slice(first, -1));
    if (!entries) return;
    value.menu.entries = entries;
    navigate(value);
  }
  value.focus = searching || footer.startsWith('↓ to navigate') ? 'tabs' : 'list';
  value.scope = `permissions:${tab}:${searching ? 'search' : value.focus}`;
  if (searching) {
    const text = field(lines, true);
    if (text === undefined) return;
    value.menu.input = { label: 'Search rules', value: text };
    value.input = EDIT;
    control(value, 'list', 'Show results', DOWN);
    control(value, 'back', footer.endsWith('clear') ? 'Clear search' : 'Back', ESC);
  } else {
    tabs(value);
    if (footer.includes('/ to search')) control(value, 'search', 'Search rules', '/');
    if (footer.includes('Enter to select')) control(value, 'confirm', 'Select', ENTER);
    control(value, 'back', 'Close', ESC);
  }
  return value;
}

function settings(lines: string[], title: string, footer: string, raw?: readonly string[]): NativeSnapshot | undefined {
  if (!/^Settings\s+Status\s+Config\s+Usage\s+Stats$/.test(title) || footer !== '←/→ to switch · Esc to close') return;
  const tab = selectedTab(raw, 'Settings', SETTINGS_TABS);
  if (!tab) return;
  const value = snapshot(tab === 'Usage' ? 'usage' : 'status', `settings-${tab.toLowerCase()}`, tab, lines.slice(1, -1));
  value.scope = `settings:${tab}`;
  tabs(value);
  control(value, 'back', 'Close', ESC);
  return value;
}

function tasks(lines: string[], title: string, footer: string): NativeSnapshot | undefined {
  if (title === 'Background') {
    const empty = footer === 'Esc to close' && lines.some((line) => line.trim() === 'No tasks currently running');
    if (!empty && footer !== '↑/↓ to navigate · x to stop · Enter to view · Esc to close') return;
    const first = lines.findIndex((line) => /^\s*(?:❯\s*)?(?:[⏺◯✔]\s+|Earlier in this session \(\d+\))/.test(line));
    const entries = first >= 0 ? listRows(lines.slice(first, -1), true) : undefined;
    if (!entries) return;
    const value = snapshot('tasks', 'tasks-list', title, lines.slice(1, first), entries);
    value.activeTasks = entries.filter((entry) => !entry.label.startsWith('Earlier in this session')).map((entry) => entry.label.replace(/^[⏺◯✔]\s+/, ''));
    if (!empty) {
      navigate(value);
      control(value, 'confirm', 'View task', ENTER);
      const selected = entries.find((entry) => entry.selected)!;
      if (!selected.label.startsWith('Earlier in this session')) {
        value.stopTask = selected.label.replace(/^[⏺◯✔]\s+/, '');
        control(value, 'stop', 'Stop task', 'x', true);
      }
    }
    control(value, 'back', 'Close', ESC);
    return value;
  }
  if (footer !== '← to go back · x to stop · Enter/Space to close · Esc to close' || !lines.some((line) => /^\s*Status:\s+running$/.test(line)) ||
      !lines.some((line) => line.trim() === 'shell') || !lines.some((line) => /^\s*Command:\s+\S/.test(line))) return;
  const value = snapshot('tasks', 'task-detail', title, lines.slice(1, -1));
  value.stampBody = lines.slice(1, -1).filter((line) => !/^\s*Runtime:\s+/.test(line)).join('\n').trim();
  value.stopTask = title;
  control(value, 'back', 'Back to tasks', LEFT);
  control(value, 'stop', 'Stop task', 'x', true);
  control(value, 'close', 'Close', ESC);
  return value;
}

function rewind(lines: string[], title: string, footer: string, raw?: readonly string[]): NativeSnapshot | undefined {
  if (title !== 'Rewind') return;
  if (footer === 'Esc to cancel' && lines.some((line) => line.trim() === "✘ Couldn't summarize:")) {
    const value = snapshot('rewind', 'rewind-error', title, lines.slice(1, -1));
    control(value, 'back', 'Cancel', ESC);
    return value;
  }
  if (lines.some((line) => line.trim() === 'Restore the code and/or conversation to the point before…')) {
    if (footer !== 'Enter to continue · Esc to cancel') return;
    const first = lines.findIndex((line) => line.trim() === 'Restore the code and/or conversation to the point before…') + 1;
    const blocks = lines.slice(first, -1).join('\n').split(/\n\s*\n/).map((block) => block.split('\n').filter((line) => line.trim() && !/^\s*[↑↓] \d+ more\s*$/.test(line))).filter((block) => block.length);
    const entries: NativeEntry[] = [];
    for (const block of blocks) {
      if (!/^\s*(?:❯\s*)?\S/.test(block[0]!) || block.slice(1).some((line) => line.includes('❯'))) return;
      const selected = /^\s*❯\s+/.test(block[0]!);
      const label = block[0]!.trim().replace(/^❯\s+/, '');
      entries.push({ key: String(entries.length + 1), label, ...(selected ? { selected: true } : {}), ...(block.length > 1 ? { hint: block.slice(1).map((line) => line.trim()).join(' ') } : {}) });
    }
    if (!validRows(entries)) return;
    const value = snapshot('rewind', 'rewind-timeline', title, [lines[first - 1]!], entries);
    navigate(value);
    control(value, 'confirm', 'Continue', ENTER);
    control(value, 'back', 'Cancel', ESC);
    return value;
  }
  if (!lines.some((line) => line.trim() === 'Restore to the point before you sent this message:')) return;
  const first = lines.findIndex((line) => /^\s*❯?\s*1\./.test(line));
  let summaryContext: string | undefined;
  const options = lines.slice(first).map((line) => {
    const field = /^(\s*❯\s*\d+\.\s+(Summarize (?:from|up to) here)):\s?(.*)$/.exec(line);
    if (!field) return line;
    const text = field[3]!;
    const rawRow = raw?.[lastIndex(raw, (row) => row.includes('❯') && row.includes(`${field[2]}:`))];
    // Подсказка нарисована внутри выбранного пункта. Введённая буквально такая
    // же фраза отличается от неё курсором после текста и остаётся значением поля.
    const typedPlaceholder = rawRow !== undefined && /add context \(optional\)\x1b\[7m \x1b\[(?:0|27)m/.test(rawRow);
    summaryContext = text === 'add context (optional)' && !typedPlaceholder ? '' : text;
    return field[1]!;
  });
  const entries = first < 0 ? undefined : numbered(options);
  // Эти подписи определяют эффект Enter; незнакомое действие не получает клавиши.
  const allowed = ['Restore conversation', 'Restore code and conversation', 'Restore code', 'Summarize from here', 'Summarize up to here', 'Never mind'];
  if (!entries || entries.at(-1)!.label !== 'Never mind' || entries.some((entry) => !allowed.includes(entry.label) || entry.hint !== undefined)) return;
  const value = snapshot('rewind', 'rewind-options', title, lines.slice(1, first), entries);
  const checkpoint = lines.slice(1, first).filter((line) => /^\s*│/.test(line));
  if (!checkpoint.length) return;
  value.scope = checkpoint.join('\n');
  const selection = entries.find((entry) => entry.selected)!.label;
  if (summaryContext !== undefined) {
    value.menu.input = { label: 'Summary context', value: summaryContext, placeholder: 'add context (optional)' };
    value.input = EDIT;
  }
  value.historyChanged = selection === 'Restore conversation' || selection === 'Restore code and conversation' || selection.startsWith('Summarize ');
  navigate(value);
  control(value, 'confirm', 'Confirm', ENTER, selection !== 'Never mind');
  control(value, 'back', 'Back', ESC);
  return value;
}

function mcp(lines: string[], title: string, footer: string): NativeSnapshot | undefined {
  if (title === 'MCP servers') {
    if (!/^(?:↑\/↓ to navigate · )?Enter to view · Esc to close$/.test(footer) || !lines.some((line) => /^\s*\d+ servers?$/.test(line))) return;
    const candidates = lines.slice(1, -1).filter((line) => /^\s*(?:❯\s*)?[✔◯]\s+/.test(line));
    const entries = listRows(candidates);
    if (!entries) return;
    const value = snapshot('mcp', 'mcp-list', title, [], entries);
    navigate(value);
    control(value, 'confirm', 'View server', ENTER);
    control(value, 'back', 'Close', ESC);
    return value;
  }
  if (lines[1]?.trim() === 'MCP server') {
    if (footer !== '↑/↓ to navigate · Enter to select · Esc to go back' || !lines.some((line) => /^\s*Status:\s+[✔◯] (?:connected|disabled)$/.test(line))) return;
    const first = lines.findIndex((line) => /^\s*❯\s+/.test(line));
    // При перемещении указателя первые действия остаются выше него.
    const actionStart = lines.findIndex((line) => /^\s*(?:❯\s*)?(?:View tools|Reconnect|Disable in this project|Enable|Back)$/.test(line));
    const entries = first >= 0 && actionStart >= 0 ? listRows(lines.slice(actionStart, -1)) : undefined;
    const allowed = ['View tools', 'Reconnect', 'Disable in this project', 'Enable', 'Back'];
    if (!entries || entries.some((entry) => !allowed.includes(entry.label))) return;
    const value = snapshot('mcp', 'mcp-detail', title, lines.slice(1, actionStart), entries);
    navigate(value);
    control(value, 'confirm', 'Select', ENTER, entries.find((entry) => entry.selected)?.label === 'Disable in this project');
    control(value, 'back', 'Back', ESC);
    return value;
  }
  if (title.startsWith('Tools for ')) {
    if (!/^(?:↑\/↓ to navigate · )?Enter to view · Esc to go back$/.test(footer)) return;
    const count = lines.findIndex((line) => /^\s*\d+ tools?$/.test(line));
    const entries = count >= 0 ? listRows(lines.slice(count + 1, -1)) : undefined;
    if (!entries) return;
    const value = snapshot('mcp', 'mcp-tools', title, [], entries);
    navigate(value);
    control(value, 'confirm', 'View tool', ENTER);
    control(value, 'back', 'Back', ESC);
    return value;
  }
  if (footer === 'Esc to go back' && lines.some((line) => /^\s*Full name:\s+mcp__\S+$/.test(line)) && lines.some((line) => line.trim() === 'Description')) {
    const value = snapshot('mcp', 'mcp-tool', title, lines.slice(1, -1));
    control(value, 'back', 'Back', ESC);
    return value;
  }
  return;
}

function btw(lines: string[], raw?: readonly string[]): NativeSnapshot | undefined {
  const top = lastIndex(lines, line => /^▔{10,}$/.test(line));
  if (top < 0) return;
  let first = top + 1;
  const hidden = /^\s*\(\+\d+ earlier \/btw\)$/.test(lines[first] ?? '');
  if (hidden) first++;
  const heading = /^( *)\/btw \S/.exec(lines[first] ?? '');
  if (!heading) return;
  const pad = heading[1]!;
  let end = first;
  while (lines[end]?.startsWith(pad + '/btw ')) end++;
  if (lines[end] !== '') return;
  const footerStart = lines.lastIndexOf('') + 1;
  if (footerStart <= end + 1) return;
  const footer = lines.slice(footerStart).map(line => line.trim()).join(' ');
  const hints = footer.split(/\s*·\s*/);
  if (hints.at(-1) !== 'Esc to close' ||
      !lines.slice(footerStart).every(line => line.startsWith(pad) && line[pad.length] !== ' ')) return;
  const bodyPad = pad + '  ';
  const rows = lines.slice(end + 1, footerStart - 1);
  if (!rows.length || rows.some(line => line && !line.startsWith(bodyPad))) return;

  const selected = end === first + 1 ? first :
    lines.findIndex((_, i) => i >= first && i < end && /\x1b\[1m\/btw /.test(raw?.[i] ?? ''));
  const scrolling = hints.includes('↑/↓ to scroll');
  let up = false;
  let down = false;
  const body = rows.map(line => {
    let text = line.slice(bodyPad.length);
    if (scrolling && /\s+[↑↓]$/.test(line)) {
      up ||= line.endsWith('↑');
      down ||= line.endsWith('↓');
      text = text.slice(0, -1).trimEnd();
    }
    return text;
  });
  if (body.length === 1 && /^\S Answering…$/.test(body[0]!)) body[0] = 'Answering…';
  const title = selected < 0 ? '/btw' : lines[selected]!.trim();
  const value = snapshot('btw', 'btw', title, body);
  if (up) control(value, 'up', 'Scroll up', UP);
  if (down) control(value, 'down', 'Scroll down', DOWN);
  if (hints.includes('⇧←/→ to browse')) {
    if (hidden || selected !== first) control(value, 'previous', 'Previous question', '\x1b[1;2D');
    if (selected !== end - 1) control(value, 'next', 'Next question', '\x1b[1;2C');
  }
  control(value, 'close', 'Close', ESC);
  return value;
}

/** Простое модальное сообщение: абзацы на одном отступе, затем отдельный абзац с клавишами. */
export function readClaudeNotice(popup: string[]): NativeSnapshot | undefined {
  const first = popup.find(line => line.trim());
  const pad = first && /^ +(?=\S)/.exec(first)?.[0];
  if (!pad || popup.some(line => line && (!line.startsWith(pad) || !/^\S/.test(line.slice(pad.length))))) return;
  const text = popup.map(line => line.slice(pad.length));
  // Поля, меню со своим указателем и списки вариантов требуют своего разборщика.
  if (text.some(line => /^(?:[❯›╭╰│┌└▏]|\d+[.)]\s|\[[ xX]\]\s)/u.test(line))) return;
  const paragraphs = text.join('\n').trim().split(/\n{2,}/u);
  if (paragraphs.length < 2) return;
  const footer = paragraphs.pop()!.replace(/\s+/gu, ' ');
  const keys = /^(Enter to (continue|confirm)(?: · Esc to cancel)?|Esc to close)$/.exec(footer);
  if (!keys) return;
  const title = paragraphs.shift()!.replace(/\s+/gu, ' ');
  const value = snapshot('notice', 'notice', title, [paragraphs.join('\n\n')]);
  if (keys[2] === 'continue') control(value, 'continue', 'Continue', ENTER);
  if (keys[2] === 'confirm') control(value, 'confirm', 'Confirm', ENTER);
  if (footer.endsWith('Esc to cancel')) control(value, 'cancel', 'Cancel', ESC);
  if (footer === 'Esc to close') control(value, 'close', 'Close', ESC);
  return value;
}

function trust(lines: string[]): NativeSnapshot | undefined {
  const end = lines.length - 1;
  if (lines[end]?.trim() !== 'Enter to confirm · Esc to cancel') return;
  const start = lastIndex(lines, line => /^\s*─{10,}\s*$/.test(line));
  if (start < 0) return;
  const popup = lines.slice(start + 1, end);
  while (popup.length && !popup[0]!.trim()) popup.shift();
  if (popup[0]?.trim() !== 'Accessing workspace:') return;
  const first = popup.findIndex(line => /^\s*(?:❯\s*)?No, exit\s*$/.test(line));
  if (first < 0) return;
  const entries = listRows(popup.slice(first));
  if (!entries || entries.length !== 2 || entries[0]!.label !== 'No, exit' ||
      entries[1]!.label !== 'Yes, I trust this folder') return;
  const body = popup.slice(1, first);
  if (!body.some(line => line.includes('Quick safety check:')) ||
      !body.some(line => line.includes("Claude Code'll be able to read, edit, and execute files here."))) return;
  const value = snapshot('permissions', 'trust', 'Accessing workspace:', body, entries);
  navigate(value);
  control(value, 'confirm', 'Confirm', ENTER, entries[1]!.selected === true);
  control(value, 'back', 'Cancel', ESC);
  return value;
}

export function readClaudeNative(lines: string[], raw?: readonly string[]): NativeSnapshot | undefined {
  const workspace = trust(lines);
  if (workspace) return workspace;
  const side = btw(lines, raw);
  if (side) return side;
  // Нативные меню начинаются ниже отдельной верхней линейки. Текст в истории
  // и похожий список над обычной строкой ввода не дают действий.
  const start = lastIndex(lines, (line) => /^▔{10,}/.test(line.trimStart()));
  if (start < 0) return;
  const popup = lines.slice(start + 1);
  while (popup.length && !popup[0]!.trim()) popup.shift();
  while (popup.length && !popup.at(-1)!.trim()) popup.pop();
  if (!popup.length || popup.some((line) => /^─{10,}/.test(line.trimStart()))) return;
  const title = popup[0]!.trim();
  const footer = popup.at(-1)!.trim();
  return model(popup, title, footer) ?? permissions(popup, title, footer, raw) ??
    settings(popup, title, footer, raw) ?? tasks(popup, title, footer) ?? rewind(popup, title, footer, raw) ?? mcp(popup, title, footer);
}

export function readClaudeReport(lines: string[], command: NativeCommand): NativeSnapshot | undefined {
  const name = ({ context: 'context', mcp: 'mcp', fork: 'branch', new: 'clear' } as Partial<Record<NativeCommand, string>>)[command];
  if (!name) return;
  const rules = lines.map((line, i) => /^─{10,}/.test(line.trimStart()) ? i : -1).filter((i) => i >= 0);
  if (rules.length < 2) return;
  const inputTop = rules.at(-2)!;
  const inputBottom = rules.at(-1)!;
  if (inputBottom !== inputTop + 2 || lines[inputTop + 1]!.trim() !== '❯') return;
  const before = lines.slice(0, inputTop);
  const at = lastIndex(before, (line) => /^\s*❯ /.test(line));
  if (at < 0 || !new RegExp(`^\\s*❯ /${name}(?: all)?$`).test(before[at]!)) return;
  const body = before.slice(at + 1).filter((line) => !/^\s+Not logged in · run \/login$/.test(line)).join('\n').trim().replace(/^⎿\s*/, '');
  if (command === 'new') {
    const header = before.slice(0, at).filter((line) => line.trim());
    if (body || header.length !== 3 || !/Claude Code v\d+(?:\.\d+)+$/.test(header[0]!)) return;
  }
  const title = { context: 'Context usage', mcp: 'MCP servers', fork: 'Branch session', new: 'New conversation' }[command as 'context' | 'mcp' | 'fork' | 'new'];
  if (command === 'context' && !body.startsWith('Context usage')) return;
  if (command === 'mcp' && !body.startsWith('No MCP servers loaded.')) return;
  if (command === 'fork' && !body.startsWith('Branched session.')) return;
  const value = snapshot(command, `${command}-report`, title, body ? [body] : []);
  value.menu.report = true;
  return value;
}

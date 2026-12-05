import { createHash, randomUUID } from 'node:crypto';
import { AUTOSAVE_LIMIT } from '@termhub/protocol/workbench';
import type { AutosaveLayout, AutosaveSummary, SavedLayout, SavedSession, SavedWorkspace } from '@termhub/protocol/workbench';

export type StoredEntry = SavedSession & { identity: string; lastSession?: string; observed?: string; unverified?: boolean; unconfirmedStart?: boolean; launchTag?: string };
export type StoredWorkspace = Omit<SavedWorkspace, 'entries'> & { entries: StoredEntry[] };
type StoredIssue = { entryId: string; session: string; detail: string; identity?: string };
export type AutomaticSnapshot = StoredWorkspace & { overflow: number; issues: StoredIssue[] };

/** В первой версии снимка предупреждение привязывалось к имени сессии. Для ошибок
 *  без записи нужен воспроизводимый ID даже при повторном чтении старого файла. */
export function migrateIssueIds(w: AutomaticSnapshot): void {
  for (const [index, issue] of w.issues.entries()) {
    if (issue.entryId !== undefined) continue;
    const matches = w.entries.filter(e => e.session === issue.session);
    issue.entryId = matches.length === 1 ? matches[0].id :
      'issue-' + createHash('sha256').update(w.id + ':' + index).digest('hex');
  }
}
export function unavailableIssues(w: AutomaticSnapshot) {
  const saved = new Set(w.entries.map(e => e.id));
  return w.issues.filter(i => !saved.has(i.entryId));
}
export type SessionChange = { type: 'create'; name: string } | { type: 'kill'; name: string; identity?: string } | { type: 'rename'; name: string; newName: string; identity?: string };

export function summary(w: AutomaticSnapshot): AutosaveSummary {
  const omitted = unavailableIssues(w);
  return { id: w.id, revision: w.revision, updatedAt: w.updatedAt, count: w.entries.length + omitted.length, overflow: w.overflow, issues: w.issues.map(({session,detail}) => ({session,detail})) };
}

/** Раскладка хранит ID записей. На проводе браузер знает только имена живых сессий. */
export function checkpointLayout(entries: StoredEntry[], prior?: SavedLayout, update?: AutosaveLayout): SavedLayout {
  const ids = new Map(entries.map(e => [e.session, e.id]));
  const valid = new Set(entries.map(e => e.id));
  const mentioned = (names?: string[]): string[] => (names ?? []).flatMap(n => ids.get(n) ?? []);
  const order = [...new Set([...mentioned(update?.order), ...(prior?.order ?? []).filter(id => valid.has(id)), ...valid])];
  const selected = update?.active && ids.get(update.active);
  const panes = selected ? mentioned(update?.panes) : (prior?.panes ?? []).filter(id => valid.has(id));
  const split = panes.length >= 2;
  let active = selected || (prior && valid.has(prior.active) && prior.active) || order[0] || '';
  if (split && !panes.includes(active)) active = panes[0];
  const views = Object.fromEntries(entries.map(e => [e.id, (update?.views && Object.hasOwn(update.views, e.session) && update.views[e.session]) || prior?.views[e.id] || (e.preset === 'claude' || e.preset === 'codex' ? 'chat' : 'term')]));
  return { mode: split ? 'split' : 'single', order, active, views, ...(split ? { panes } : {}) };
}

/** При второй потере tmux добавляем новые сессии в защищённую копию. Порядок,
 *  раскладка и беседы первого сбоя сохраняются, даже если имена использовали повторно. */
export function mergeRecovery(copy: AutomaticSnapshot, lost: AutomaticSnapshot): void {
  let room = AUTOSAVE_LIMIT - summary(copy).count;
  let overflow = lost.overflow;
  const remapped = new Map<string, string>();
  const taken = new Set([...copy.entries.map(e => e.id), ...copy.issues.map(i => i.entryId)]);
  for (const e of lost.entries) {
    if (copy.entries.some(old => old.identity === e.identity && old.resume?.id === e.resume?.id && old.preset === e.preset)) continue;
    if (!room) { overflow++; continue; }
    const id = taken.has(e.id) ? randomUUID() : e.id;
    taken.add(id);
    copy.entries.push({ ...e, id }); remapped.set(e.id, id); room--;
  }
  for (const i of lost.issues) {
    if (lost.entries.some(e => e.id === i.entryId)) {
      const entryId = remapped.get(i.entryId);
      if (entryId) copy.issues.push({ ...i, entryId });
      continue;
    }
    if (copy.issues.some(old => old.entryId === i.entryId)) continue;
    if (!room) { overflow++; continue; }
    const entryId = taken.has(i.entryId) ? randomUUID() : i.entryId;
    taken.add(entryId); room--;
    copy.issues.push({ ...i, entryId });
  }
  const order = lost.layout.order.filter(id => remapped.has(id));
  if (!copy.layout.order.length && order.length) {
    const mapped = (ids: string[]) => ids.flatMap(id => remapped.get(id) ?? []);
    copy.layout = { ...lost.layout, order: [], views: {}, active: remapped.get(lost.layout.active) ?? remapped.get(order[0])!,
      ...(lost.layout.panes && { panes: mapped(lost.layout.panes) }) };
  }
  for (const id of order) {
    copy.layout.order.push(remapped.get(id)!);
    copy.layout.views[remapped.get(id)!] = lost.layout.views[id];
  }
  copy.overflow += overflow;
  copy.revision++;
}

// Инвентарь хранит одну запись на tmux-сессию, даже при смене активной панели.
// Альтернативные источники могут передавать непрозрачный идентификатор.
export function sessionGeneration(identity: string): string {
  const match = /^(\d+:\$\d+:\d+):%\d+:\d+$/.exec(identity);
  return match ? 'tmux:' + match[1] : 'source:' + identity;
}
function sameSessionGeneration(left: string | undefined, right: string | undefined): boolean {
  return !!left && !!right && sessionGeneration(left) === sessionGeneration(right);
}

/** Имя сессии меняется и может использоваться заново. Изменяем только записи
 *  фактического поколения, в том числе его самостоятельную ошибку. */
export function applySessionChange(snapshot: AutomaticSnapshot, change: SessionChange, recovery: boolean): boolean {
  if (change.type === 'create') return false;
  let unsettled = false;
  if (!recovery) for (const e of snapshot.entries) {
    if (e.session === change.name && !sameSessionGeneration(e.identity, change.identity)) {
      // Имя указывает на другое поколение. До следующего list сохраняем запись
      // и если list сам завершится ошибкой, при перезапуске повторим сверку.
      e.unverified = true;
      unsettled = true;
    }
  }
  if (!change.identity) return unsettled;
  const ids = new Set(snapshot.entries.filter(e => sameSessionGeneration(e.identity, change.identity)).map(e => e.id));
  for (const issue of snapshot.issues) if (sameSessionGeneration(issue.identity, change.identity)) ids.add(issue.entryId);
  if (!ids.size) return unsettled;
  if (change.type === 'kill') {
    snapshot.entries = snapshot.entries.filter(e => !ids.has(e.id));
    snapshot.issues = snapshot.issues.filter(i => !ids.has(i.entryId));
    snapshot.layout = checkpointLayout(snapshot.entries, snapshot.layout);
  } else {
    for (const e of snapshot.entries) if (ids.has(e.id)) {
      if (recovery || e.lastSession) e.lastSession = change.newName;
      if (!recovery) e.session = change.newName;
    }
    for (const i of snapshot.issues) if (ids.has(i.entryId) && (!recovery || !snapshot.entries.some(e => e.id === i.entryId))) i.session = change.newName;
  }
  if (!recovery || change.type === 'kill') {
    snapshot.revision++;
    snapshot.updatedAt = Date.now();
  }
  return true;
}

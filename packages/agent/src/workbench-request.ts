import { AUTOSAVE_LIMIT, type AutosaveLayout } from '@termhub/protocol/workbench';
import type { ProjectInput, ProjectLauncher, ResumeDescriptor, SavedLayout, TaskInput, WorkbenchRequest, WorkbenchResult, WorkspaceInput } from '@termhub/protocol/workbench';

// До 256 имён UTF-8 плюс те же имена в карте видов.
export const AUTOSAVE_LAYOUT_BYTES = 512 * 1024;
export type WorkbenchHandler = (raw: unknown) => Promise<WorkbenchResult>;
export const WORKBENCH_LIMITS = { projects: 200, tasks: 2000, workspaces: 200, entries: 32, launchers: 20 } as const;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const PRESETS = new Set(['zsh', 'claude', 'codex', 'opencode']);
const VIEWS = new Set(['chat', 'term', 'files', 'repo']);
const STATUSES = new Set(['todo', 'doing', 'review', 'done']);
type Raw = Record<string, unknown>;
function object(v: unknown): Raw {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Expected object');
  return v as Raw;
}
function string(v: unknown, max: number, empty = false): string {
  if (typeof v !== 'string' || v.length > max || (!empty && !v.trim()) || v.includes('\0')) throw new Error('Invalid string');
  return v;
}
export function workbenchId(v: unknown): v is string { return typeof v === 'string' && ID_RE.test(v); }
function id(v: unknown): string { if (!workbenchId(v)) throw new Error('Invalid ID'); return v; }
function revision(v: unknown): number { if (!Number.isSafeInteger(v) || (v as number) < 1) throw new Error('Invalid revision'); return v as number; }
function version(r: Raw): { id?: string; revision?: number } {
  if (r.id === undefined && r.revision === undefined) return {};
  return { id: id(r.id), revision: revision(r.revision) };
}
function flag(v: unknown): boolean | undefined { if (v !== undefined && typeof v !== 'boolean') throw new Error('Invalid flag'); return v as boolean | undefined; }
function session(v: unknown): string {
  const s = string(v, 256);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error('Invalid session');
  return s;
}
export function workbenchSubpath(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 4096 && !v.startsWith('/') && !/[\\\x00-\x1f\x7f]/.test(v)
    && (v === '.' || v.split('/').every((s) => s !== '' && s !== '.' && s !== '..'));
}
function subpath(v: unknown): string { if (!workbenchSubpath(v)) throw new Error('Invalid path'); return v; }
export function validResume(v: unknown): v is ResumeDescriptor {
  if (!v || typeof v !== 'object') return false;
  const r = v as Raw;
  return r.provider === 'codex' ? typeof r.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.id)
    : r.provider === 'claude' && typeof r.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(r.id);
}
function launcher(v: unknown): ProjectLauncher {
  const r = object(v);
  if (typeof r.preset !== 'string' || !PRESETS.has(r.preset)) throw new Error('Invalid preset');
  if (r.command !== undefined && r.preset !== 'zsh') throw new Error('Commands require shell preset');
  return { id: id(r.id), label: string(r.label, 160), preset: r.preset as ProjectLauncher['preset'],
    ...(r.command === undefined ? {} : { command: string(r.command, 16_384) }),
    ...(r.agentEvents === undefined ? {} : { agentEvents: flag(r.agentEvents) }) };
}
function project(v: unknown): ProjectInput {
  const r = object(v);
  let launchers: ProjectLauncher[] | undefined;
  if (r.launchers !== undefined) {
    if (!Array.isArray(r.launchers) || r.launchers.length > WORKBENCH_LIMITS.launchers) throw new Error('Too many launchers');
    launchers = r.launchers.map(launcher);
    if (new Set(launchers.map((l) => l.id)).size !== launchers.length) throw new Error('Duplicate launcher');
  }
  return { ...version(r), name: string(r.name, 160), root: string(r.root, 4096), path: subpath(r.path),
    ...(r.goal === undefined ? {} : { goal: string(r.goal, 16_384, true) }), ...(launchers === undefined ? {} : { launchers }) };
}
function task(v: unknown): TaskInput {
  const r = object(v);
  if (r.status !== undefined && (typeof r.status !== 'string' || !STATUSES.has(r.status))) throw new Error('Invalid task status');
  return { ...version(r), title: string(r.title, 240),
    ...(r.description === undefined ? {} : { description: string(r.description, 32_768, true) }),
    ...(r.session === undefined ? {} : { session: session(r.session) }),
    ...(r.status === undefined ? {} : { status: r.status as TaskInput['status'] }) };
}
function layout(v: unknown, ids: string[]): SavedLayout {
  const r = object(v);
  if (r.mode !== 'single' && r.mode !== 'split') throw new Error('Invalid layout mode');
  if (!Array.isArray(r.order) || r.order.length !== ids.length || new Set(r.order).size !== ids.length || !r.order.every((x) => typeof x === 'string' && ids.includes(x))) throw new Error('Invalid layout order');
  const active = id(r.active);
  if (!ids.includes(active)) throw new Error('Invalid active entry');
  const rawViews = object(r.views);
  if (Object.keys(rawViews).length !== ids.length) throw new Error('Invalid views');
  const views: SavedLayout['views'] = {};
  for (const entry of ids) {
    if (typeof rawViews[entry] !== 'string' || !VIEWS.has(rawViews[entry] as string)) throw new Error('Invalid view');
    Object.defineProperty(views, entry, { value: rawViews[entry], enumerable: true, writable: true, configurable: true });
  }
  let panes: string[] | undefined;
  if (r.panes !== undefined) {
    if (!Array.isArray(r.panes) || !r.panes.length || r.panes.length > 4 || new Set(r.panes).size !== r.panes.length || !r.panes.every((x) => ids.includes(x))) throw new Error('Invalid panes');
    panes = [...r.panes] as string[];
  }
  return { mode: r.mode, order: [...r.order] as string[], active, views, ...(panes ? { panes } : {}) };
}
export function parseWorkspace(v: unknown, maxEntries: number = WORKBENCH_LIMITS.entries, allowRepeatedNames = false): WorkspaceInput {
  const r = object(v);
  if (!Array.isArray(r.entries) || !r.entries.length || r.entries.length > maxEntries) throw new Error('Invalid entries');
  const entries = r.entries.map((v) => { const e = object(v); return { id: id(e.id), session: session(e.session) }; });
  if (new Set(entries.map((e) => e.id)).size !== entries.length || (!allowRepeatedNames && new Set(entries.map((e) => e.session)).size !== entries.length)) throw new Error('Duplicate entry');
  return { ...version(r), name: string(r.name, 160), ...(r.projectId === undefined ? {} : { projectId: id(r.projectId) }), entries, layout: layout(r.layout, entries.map((e) => e.id)) };
}

function autoLayout(r: Raw): AutosaveLayout {
  if (!Array.isArray(r.order) || !r.order.length || r.order.length > AUTOSAVE_LIMIT) throw new Error('Invalid session order');
  const order = r.order.map(session);
  if (new Set(order).size !== order.length) throw new Error('Duplicate session');
  const active = r.active === undefined ? undefined : session(r.active);
  if (active && !order.includes(active)) throw new Error('Invalid active session');
  let panes: string[] | undefined;
  if (r.panes !== undefined) {
    if (!Array.isArray(r.panes) || r.panes.length < 2 || r.panes.length > 4) throw new Error('Invalid split');
    panes = r.panes.map(session);
    if (!active || !panes.includes(active) || panes.some(n => !order.includes(n)) || new Set(panes).size !== panes.length) throw new Error('Invalid split');
  }
  const views = Object.entries(object(r.views ?? {}));
  if (views.some(([n, v]) => !order.includes(n) || typeof v !== 'string' || !VIEWS.has(v))) throw new Error('Invalid session view');
  return { order, active, panes, views: Object.fromEntries(views) as AutosaveLayout['views'] };
}

/** На обоих проводах разбираются одни поля; resume, cwd и baseline клиент не задаёт. */
export function parseWorkbenchRequest(value: unknown): WorkbenchRequest | null {
  try {
    const r = object(value);
    switch (r.action) {
      case 'autosave-status': return { action: r.action };
      case 'autosave-layout': return { action: r.action, ...autoLayout(r) };
      case 'autosave-inspect': case 'autosave-dismiss': return { action: r.action, workspaceId: id(r.workspaceId), revision: revision(r.revision) };
      case 'autosave-restore': return { action: r.action, workspaceId: id(r.workspaceId), revision: revision(r.revision), allowFresh: flag(r.allowFresh) };
      case 'list': return { action: r.action };
      case 'project-save': return { action: r.action, project: project(r.project) };
      case 'project-delete': return { action: r.action, projectId: id(r.projectId), revision: revision(r.revision) };
      case 'task-save': return { action: r.action, projectId: id(r.projectId), task: task(r.task) };
      case 'task-delete': case 'task-start': return { action: r.action, projectId: id(r.projectId), taskId: id(r.taskId), revision: revision(r.revision) };
      case 'task-review': return { action: r.action, projectId: id(r.projectId), taskId: id(r.taskId) };
      case 'task-diff': return { action: r.action, projectId: id(r.projectId), taskId: id(r.taskId), file: subpath(r.file) };
      case 'workspace-save': return { action: r.action, workspace: parseWorkspace(r.workspace) };
      case 'workspace-inspect': return { action: r.action, workspaceId: id(r.workspaceId) };
      case 'workspace-restore': return { action: r.action, workspaceId: id(r.workspaceId), revision: revision(r.revision), allowFresh: flag(r.allowFresh), agentEvents: flag(r.agentEvents) };
      case 'workspace-delete': return { action: r.action, workspaceId: id(r.workspaceId), revision: revision(r.revision) };
      case 'run-launch': return { action: r.action, projectId: id(r.projectId), launcherId: id(r.launcherId), revision: revision(r.revision) };
      default: return null;
    }
  } catch { return null; }
}

export async function workbenchRequest(handle: WorkbenchHandler, raw: unknown): Promise<WorkbenchResult> {
  try { return await handle(raw); }
  catch { return { ok: false, reason: 'unavailable', detail: 'Workbench request failed' }; }
}

import fsp from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SessionInfo } from '@termhub/protocol';
import { AUTOSAVE_LIMIT, type AutosaveLayout, type AutosaveStatus } from '@termhub/protocol/workbench';
import { applySessionChange, checkpointLayout, mergeRecovery, migrateIssueIds, unavailableIssues, sessionGeneration, summary, type AutomaticSnapshot, type SessionChange, type StoredEntry, type StoredWorkspace } from './workbench-autosave.js';
import type { ProjectInput, ResumeDescriptor, ReviewDiff, ReviewSummary, SavedWorkspace, TaskInput, WorkbenchFailure, WorkbenchProject, WorkbenchRequest, WorkbenchResult, WorkbenchTask, WorkspaceInput, WorkspaceInspection, WorkspaceRestore } from '@termhub/protocol/workbench';
import type { SavedSessionDescription, SavedSessionStart } from './sessions.js';
import { parseWorkbenchRequest, parseWorkspace, validResume, workbenchId, workbenchSubpath, WORKBENCH_LIMITS } from './workbench-request.js';

export interface WorkbenchSessionSource {
  list(): Promise<SessionInfo[]>;
  describeSaved(name: string, options?: { paneMetadataOnly?: boolean }): Promise<SavedSessionDescription>;
  onChange?(listener: (change: SessionChange) => Promise<void>): () => void;
  startSaved(req: SavedSessionStart): Promise<{ name: string; reused: boolean; identity?: string }>;
}
export interface WorkbenchReviews {
  capture(project: WorkbenchProject): Promise<string>;
  files(baselineId: string, project: WorkbenchProject): Promise<ReviewSummary>;
  diff(baselineId: string, project: WorkbenchProject, file: string): Promise<ReviewDiff>;
}
export interface WorkbenchOptions {
  dataDir: string; roots: string[]; sessions: WorkbenchSessionSource;
  locateResume?: (session: string) => Promise<ResumeDescriptor | undefined>;
  reviews?: WorkbenchReviews; refreshMs?: number;
}
type StoredTask = WorkbenchTask & { baselineId?: string };
interface State { version: 1; projects: WorkbenchProject[]; tasks: StoredTask[]; workspaces: StoredWorkspace[]; current?: AutomaticSnapshot; recovery?: AutomaticSnapshot }
const MAX_STORE_BYTES = 8 * 1024 * 1024;
const queues = new Map<string, Promise<unknown>>();
const exec = promisify(execFile);
class WorkbenchError extends Error {
  constructor(readonly reason: WorkbenchFailure['reason'], message: string) { super(message); }
}
function fail(reason: WorkbenchFailure['reason'], message: string): never { throw new WorkbenchError(reason, message); }
function message(err: unknown): string { return err instanceof Error ? err.message : String(err); }
function within(root: string, file: string): boolean { const rel = path.relative(root, file); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)); }
function taskPublic(t: StoredTask): WorkbenchTask { const { baselineId: _baseline, ...rest } = t; return rest; }
function workspacePublic(w: StoredWorkspace): SavedWorkspace {
  return { ...w, entries: w.entries.map(({ identity: _identity, lastSession: _last, observed: _observed, unverified: _unverified, unconfirmedStart: _unconfirmedStart, launchTag: _launchTag, ...e }) => e) };
}
function checkRevision(record: { revision: number }, revision: number | undefined): void {
  if (record.revision !== revision) fail('conflict', 'This record changed on another device; reload before editing');
}
function nextRevision(record?: { revision: number }): number {
  const next = (record?.revision ?? 0) + 1;
  if (!Number.isSafeInteger(next)) fail('limit', 'Revision limit reached');
  return next;
}

/** Все чтения/мутации одного файла идут последовательно, включая несколько экземпляров сервиса. */
export class WorkbenchService {
  private readonly dir: string;
  private readonly file: string;
  private timer?: ReturnType<typeof setInterval>;
  private refreshing = false;
  private initialCapture = true;
  private autosaveError?: string;
  private readonly unsubscribe?: () => void;
  constructor(private readonly opts: WorkbenchOptions) {
    this.dir = path.resolve(opts.dataDir, 'workbench');
    this.file = path.join(this.dir, 'state.json');
    const interval = opts.refreshMs ?? 15_000;
    const backgroundCheckpoint = async (change?: SessionChange): Promise<void> => {
      try { await this.checkpoint(change); } catch (err) { console.warn('Autosave:', message(err)); }
    };
    this.unsubscribe = opts.sessions.onChange?.(backgroundCheckpoint);
    if (interval > 0) {
      void backgroundCheckpoint();
      this.timer = setInterval(() => {
        if (this.refreshing) return;
        this.refreshing = true;
        void backgroundCheckpoint().then(() => this.refreshResumes()).catch(() => {}).finally(() => { this.refreshing = false; });
      }, Math.max(interval, 1000));
      this.timer.unref();
    }
  }
  stop(): void { this.unsubscribe?.(); if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const prior = queues.get(this.file) ?? Promise.resolve();
    const pending = prior.catch(() => {}).then(fn);
    queues.set(this.file, pending);
    void pending.finally(() => { if (queues.get(this.file) === pending) queues.delete(this.file); }).catch(() => {});
    return pending;
  }
  async handle(raw: unknown): Promise<WorkbenchResult> {
    const request = parseWorkbenchRequest(raw);
    if (!request) return { ok: false, reason: 'invalid', detail: 'Invalid workbench request' };
    try { return await this.serialized(async () => this.run(request, await this.load())); }
    catch (err) { return { ok: false, reason: err instanceof WorkbenchError ? err.reason : 'unavailable', detail: message(err) }; }
  }
  private async directory(root: string, subpath: string): Promise<string> {
    if (!this.opts.roots.includes(root) || !path.isAbsolute(root) || !workbenchSubpath(subpath)) fail('invalid', 'Directory is outside configured roots');
    try {
      const base = await fsp.realpath(root);
      const resolved = await fsp.realpath(path.resolve(base, subpath));
      if (!within(base, resolved) || !(await fsp.stat(resolved)).isDirectory()) fail('invalid', 'Directory is outside configured roots');
      return resolved;
    } catch (err) {
      if (err instanceof WorkbenchError) throw err;
      fail('invalid', 'Project directory is unavailable');
    }
  }
  private async location(cwd: string): Promise<{ root: string; path: string }> {
    let actual: string;
    try { actual = await fsp.realpath(cwd); } catch { return fail('invalid', 'Session directory is unavailable'); }
    const candidates: { root: string; real: string }[] = [];
    for (const root of this.opts.roots) {
      try { const real = await fsp.realpath(root); if (within(real, actual)) candidates.push({ root, real }); } catch {}
    }
    candidates.sort((a, b) => b.real.length - a.real.length);
    const best = candidates[0];
    if (!best) fail('invalid', 'Session directory is outside configured roots');
    const relative = path.relative(best.real, actual).split(path.sep).join('/') || '.';
    await this.directory(best.root, relative);
    return { root: best.root, path: relative };
  }
  private project(state: State, id: string): WorkbenchProject {
    return state.projects.find((p) => p.id === id) ?? fail('not-found', 'Project not found');
  }
  private task(state: State, projectId: string, taskId: string): StoredTask {
    this.project(state, projectId);
    return state.tasks.find((t) => t.id === taskId && t.projectId === projectId) ?? fail('not-found', 'Task not found in this project');
  }
  private workspace(state: State, id: string): StoredWorkspace {
    return state.workspaces.find((w) => w.id === id) ?? fail('not-found', 'Workspace not found');
  }
  private async enrich(project: WorkbenchProject, sessions: SessionInfo[]): Promise<WorkbenchProject> {
    try {
      const cwd = await this.directory(project.root, project.path);
      const linked: string[] = [];
      for (const session of sessions) {
        try { if (within(cwd, await fsp.realpath(session.path))) linked.push(session.name); } catch {}
      }
      let branch: string | undefined;
      try { branch = (await exec('git', ['-C', cwd, 'symbolic-ref', '--short', '-q', 'HEAD'], { timeout: 2000, maxBuffer: 4096 })).stdout.trim() || undefined; } catch {}
      return { ...project, ...(branch ? { branch } : {}), sessions: linked };
    } catch { return { ...project, sessions: [] }; }
  }
  private async run(req: WorkbenchRequest, state: State): Promise<WorkbenchResult> {
    switch (req.action) {
      case 'autosave-status': {
        const autosave: AutosaveStatus = { ...(state.current && { current: summary(state.current) }), ...(state.recovery && { recovery: summary(state.recovery) }), ...(this.autosaveError && { error: this.autosaveError }) };
        return { ok: true, action: req.action, autosave };
      }
      case 'autosave-layout': {
        const w = state.current;
        if (!w || !req.order.some(n => w.entries.some(e => e.session === n))) fail('unavailable', 'No matching live checkpoint');
        const layout = checkpointLayout(w.entries, w.layout, req);
        if (JSON.stringify(layout) !== JSON.stringify(w.layout)) {
          w.layout = layout; w.revision = nextRevision(w); w.updatedAt = Date.now();
          await this.save(state);
        }
        return { ok: true, action: req.action };
      }
      case 'autosave-dismiss': {
        if (!state.recovery || state.recovery.id !== req.workspaceId) fail('not-found', 'Recovery copy not found');
        checkRevision(state.recovery, req.revision);
        delete state.recovery; await this.save(state);
        return { ok: true, action: req.action };
      }
      case 'autosave-inspect': case 'autosave-restore': {
        const w = [state.recovery, state.current].find(w => w && w.id === req.workspaceId) ?? fail('not-found', 'Automatic checkpoint not found');
        checkRevision(w, req.revision);
        const unavailable = unavailableIssues(w);
        if (req.action === 'autosave-inspect') {
          const inspection = await this.inspect(w);
          for (const i of unavailable) inspection.entries.push({ entryId: i.entryId, session: i.session, status: 'unavailable', detail: i.detail });
          for (const e of inspection.entries) e.detail ??= w.issues.find(i => i.entryId === e.entryId)?.detail;
          return { ok: true, action: req.action, inspection };
        }
        // Между пользовательским Restore и следующим таймером tmux уже мог исчезнуть.
        // Исходник для повторов должен лежать на диске до первого запуска.
        if (w === state.current && !state.recovery) {
          state.recovery = w; delete state.current; await this.save(state);
        }
        const restore = await this.restore(state, w, req.allowFresh === true);
        for (const e of restore.entries) {
          const saved = w.entries.find(s => s.id === e.entryId)!;
          e.session ??= saved.session;
          e.detail ??= w.issues.find(i => i.entryId === saved.id)?.detail;
        }
        for (const i of unavailable) restore.entries.push({ entryId: i.entryId, session: i.session, status: 'failed', detail: i.detail });
        const mapped = (ids: string[]) => ids.flatMap(id => Object.hasOwn(restore.mapping, id) ? [restore.mapping[id]] : []);
        const update: AutosaveLayout = {
          order: mapped(w.layout.order), active: mapped([w.layout.active])[0], panes: mapped(w.layout.panes ?? []),
          views: Object.fromEntries(w.layout.order.flatMap(id => mapped([id]).map(n => [n, w.layout.views[id]]))),
        };
        if (w === state.current && state.recovery && (w.overflow || restore.entries.some(e => e.status === 'failed'))) {
          mergeRecovery(state.recovery, w);
          delete state.current; await this.save(state);
        }
        await this.captureAutomatic(state, undefined, update);
        if (w === state.recovery && !w.overflow && restore.entries.every(e => e.status !== 'failed') && state.current && w.entries.every(e => state.current!.entries.some(live => live.session === e.lastSession && live.identity === e.identity && live.preset === e.preset && (!e.resume || live.resume?.id === e.resume.id)))) {
          delete state.recovery; await this.save(state);
        }
        return { ok: true, action: req.action, restore };
      }
      case 'list': {
        const sessions = await this.opts.sessions.list().catch(() => []);
        return { ok: true, action: req.action, projects: await Promise.all(state.projects.map((p) => this.enrich(p, sessions))), tasks: state.tasks.map(taskPublic), workspaces: state.workspaces.map(workspacePublic) };
      }
      case 'project-save': return { ok: true, action: req.action, project: await this.saveProject(state, req.project) };
      case 'project-delete': {
        const p = this.project(state, req.projectId); checkRevision(p, req.revision);
        state.projects = state.projects.filter((p) => p.id !== req.projectId);
        state.tasks = state.tasks.filter((t) => t.projectId !== req.projectId);
        for (const w of state.workspaces) if (w.projectId === req.projectId) { delete w.projectId; w.revision = nextRevision(w); w.updatedAt = Date.now(); }
        await this.save(state); return { ok: true, action: req.action };
      }
      case 'task-save': return { ok: true, action: req.action, task: taskPublic(await this.saveTask(state, req.projectId, req.task)) };
      case 'task-delete': {
        const t = this.task(state, req.projectId, req.taskId); checkRevision(t, req.revision);
        state.tasks = state.tasks.filter((t) => t.id !== req.taskId);
        await this.save(state); return { ok: true, action: req.action };
      }
      case 'task-start': {
        const task = this.task(state, req.projectId, req.taskId); checkRevision(task, req.revision);
        await this.capture(task, this.project(state, req.projectId));
        task.status = 'doing'; task.revision = nextRevision(task); task.updatedAt = Date.now();
        await this.save(state); return { ok: true, action: req.action, task: taskPublic(task) };
      }
      case 'task-review': case 'task-diff': {
        const task = this.task(state, req.projectId, req.taskId);
        const project = this.project(state, req.projectId);
        await this.directory(project.root, project.path);
        if (!task.baselineId || !this.opts.reviews) fail('unavailable', 'Task has no review baseline');
        return req.action === 'task-review'
          ? { ok: true, action: req.action, review: await this.opts.reviews.files(task.baselineId, project) }
          : { ok: true, action: req.action, diff: await this.opts.reviews.diff(task.baselineId, project, req.file) };
      }
      case 'workspace-save': return { ok: true, action: req.action, workspace: workspacePublic(await this.saveWorkspace(state, req.workspace)) };
      case 'workspace-inspect': return { ok: true, action: req.action, inspection: await this.inspect(this.workspace(state, req.workspaceId)) };
      case 'workspace-delete': {
        const w = this.workspace(state, req.workspaceId); checkRevision(w, req.revision);
        state.workspaces = state.workspaces.filter((w) => w.id !== req.workspaceId);
        await this.save(state); return { ok: true, action: req.action };
      }
      case 'workspace-restore': {
        const w = this.workspace(state, req.workspaceId); checkRevision(w, req.revision);
        return { ok: true, action: req.action, restore: await this.restore(state, w, req.allowFresh === true, req.agentEvents) };
      }
      case 'run-launch': {
        const p = this.project(state, req.projectId); checkRevision(p, req.revision);
        const launcher = p.launchers.find((l) => l.id === req.launcherId) ?? fail('not-found', 'Launcher not found');
        await this.directory(p.root, p.path);
        const started = await this.opts.sessions.startSaved({ name: launchName(`${p.name}-${launcher.label}`), root: p.root, subpath: p.path, preset: launcher.preset,
          tag: `launch:${p.id}:${launcher.id}`, command: launcher.command, agentEvents: launcher.agentEvents });
        return { ok: true, action: req.action, session: started.name };
      }
    }
  }
  private async saveProject(state: State, input: ProjectInput): Promise<WorkbenchProject> {
    const prev = input.id ? this.project(state, input.id) : undefined;
    if (prev) checkRevision(prev, input.revision);
    if (!prev && state.projects.length >= WORKBENCH_LIMITS.projects) fail('limit', 'Project limit reached');
    await this.directory(input.root, input.path);
    if (prev && (prev.root !== input.root || prev.path !== input.path) && state.tasks.some((t) => t.projectId === prev.id && t.baselineId)) fail('invalid', 'A project with review baselines cannot change directory');
    const now = Date.now();
    const p: WorkbenchProject = { id: prev?.id ?? randomUUID(), revision: nextRevision(prev), name: input.name, root: input.root, path: input.path,
      goal: input.goal ?? prev?.goal ?? '', launchers: input.launchers ?? prev?.launchers ?? [], createdAt: prev?.createdAt ?? now, updatedAt: now };
    state.projects = [...state.projects.filter((x) => x.id !== p.id), p];
    await this.save(state); return p;
  }
  private async saveTask(state: State, projectId: string, input: TaskInput): Promise<StoredTask> {
    const p = this.project(state, projectId);
    const prev = input.id ? this.task(state, projectId, input.id) : undefined;
    if (prev) checkRevision(prev, input.revision);
    if (!prev && state.tasks.length >= WORKBENCH_LIMITS.tasks) fail('limit', 'Task limit reached');
    if (input.session) {
      const description = await this.opts.sessions.describeSaved(input.session);
      const cwd = await this.directory(p.root, p.path);
      if (!within(cwd, await fsp.realpath(description.cwd))) fail('invalid', 'Assigned session is outside the project');
    }
    const now = Date.now();
    const t: StoredTask = { id: prev?.id ?? randomUUID(), projectId, revision: nextRevision(prev), title: input.title,
      description: input.description ?? prev?.description ?? '', ...(input.session ? { session: input.session } : {}),
      status: input.status ?? prev?.status ?? 'todo', createdAt: prev?.createdAt ?? now, updatedAt: now,
      hasBaseline: prev?.hasBaseline ?? false, ...(prev?.baselineId ? { baselineId: prev.baselineId } : {}) };
    if (t.status === 'doing') await this.capture(t, p);
    state.tasks = [...state.tasks.filter((x) => x.id !== t.id), t]; await this.save(state); return t;
  }
  private async capture(task: StoredTask, project: WorkbenchProject): Promise<void> {
    if (task.baselineId) return;
    if (!this.opts.reviews) fail('unavailable', 'Review service is unavailable');
    await this.directory(project.root, project.path);
    const id = await this.opts.reviews.capture(project);
    if (!workbenchId(id)) fail('unavailable', 'Invalid review baseline');
    task.baselineId = id; task.hasBaseline = true;
  }
  private async resume(name: string): Promise<ResumeDescriptor | undefined> {
    try { const r = await this.opts.locateResume?.(name); return validResume(r) ? { provider: r.provider, id: r.id } : undefined; } catch { return undefined; }
  }
  private async saveWorkspace(state: State, input: WorkspaceInput): Promise<StoredWorkspace> {
    const prev = input.id ? this.workspace(state, input.id) : undefined;
    if (prev) checkRevision(prev, input.revision);
    if (!prev && state.workspaces.length >= WORKBENCH_LIMITS.workspaces) fail('limit', 'Workspace limit reached');
    const project = input.projectId ? this.project(state, input.projectId) : undefined;
    const projectCwd = project ? await this.directory(project.root, project.path) : undefined;
    const entries: StoredEntry[] = [];
    for (const entry of input.entries) {
      const desc = await this.opts.sessions.describeSaved(entry.session);
      const location = await this.location(desc.cwd);
      if (projectCwd && !within(projectCwd, await fsp.realpath(desc.cwd))) fail('invalid', 'Workspace session is outside the project');
      const resume = await this.resume(entry.session);
      if (!await this.unchanged(desc)) fail('unavailable', 'Session changed while saving; reload and try again');
      const preset = resume?.provider ?? desc.preset;
      if (!preset) fail('invalid', 'Only supported session presets can be saved');
      entries.push({ id: entry.id, session: entry.session, ...location, preset, identity: desc.identity,
        ...(resume ? { resume } : {}), ...(desc.agentEvents === undefined ? {} : { agentEvents: desc.agentEvents }) });
    }
    const now = Date.now();
    const w: StoredWorkspace = { id: prev?.id ?? randomUUID(), revision: nextRevision(prev), name: input.name,
      ...(input.projectId ? { projectId: input.projectId } : {}), entries, layout: input.layout, createdAt: prev?.createdAt ?? now, updatedAt: now };
    state.workspaces = [...state.workspaces.filter((x) => x.id !== w.id), w]; await this.save(state); return w;
  }
  private tag(w: StoredWorkspace, e: StoredEntry): string { return `workspace:${w.id}:${e.id}`; }
  private async unchanged(before: SavedSessionDescription): Promise<boolean> {
    try {
      const after = await this.opts.sessions.describeSaved(before.name);
      return after.identity === before.identity && after.cwd === before.cwd;
    } catch { return false; }
  }
  private async matching(w: StoredWorkspace, e: StoredEntry, rows: SessionInfo[], claimed: Set<string>, known: Map<string, SavedSessionDescription>): Promise<SavedSessionDescription | undefined> {
    const directory = await this.directory(e.root, e.path);
    const names = new Set(rows.map(r => r.name));
    const candidates = new Set([e.lastSession, e.session, ...names]);
    let unresolvedCandidate = false;
    for (const name of candidates) {
      if (!name || !names.has(name) || claimed.has(name)) continue;
      try {
        const d = known.get(name) ?? await this.opts.sessions.describeSaved(name, { paneMetadataOnly: 'issues' in w });
        known.set(name, d);
        const same = d.identity === e.identity && ('issues' in w || name === (e.lastSession ?? e.session));
        const sameShellSession = 'issues' in w && e.preset === 'zsh' && d.preset === 'zsh' && sessionGeneration(d.identity) === sessionGeneration(e.identity);
        const tagged = d.tag === (e.launchTag ?? this.tag(w, e));
        if ((!same && !sameShellSession && !tagged && !e.resume) || await fsp.realpath(d.cwd) !== directory) continue;
        const resume = e.preset === 'zsh' ? undefined : await this.resume(name);
        const preset = resume?.provider ?? d.preset ?? ('issues' in w && same ? 'zsh' : undefined);
        if (same && e.resume && !resume && !d.preset) throw new Error('Conversation is temporarily unverified');
        if (preset !== e.preset) continue;
        const exact = !!e.resume && resume?.provider === e.resume.provider && resume.id === e.resume.id;
        // Тег ставится одновременно с new-session: повтор после сбоя между запуском
        // и fsync узнаёт уже созданную панель, даже если ещё не появился транскрипт.
        const expectedLaunch = 'issues' in w && (!e.lastSession || (e.unconfirmedStart && name === e.lastSession));
        const launched = tagged && (same || expectedLaunch) && (!e.resume || (!resume && d.resume?.provider === e.resume.provider && d.resume.id === e.resume.id));
        if (launched || ((same || sameShellSession) && !e.resume) || exact) {
          if (await this.unchanged(d)) return d;
          throw new Error('Session changed during verification');
        }
        if (same && e.resume && !resume) throw new Error('Conversation is temporarily unverified');
      } catch (err) {
        if ('issues' in w && name === (e.lastSession ?? e.session)) {
          claimed.add(name);
          fail('unavailable', 'Could not verify the existing session; retry: ' + message(err));
        }
        if ('issues' in w && e.lastSession) {
          const candidate = known.get(name);
          if (!candidate || candidate.identity === e.identity || candidate.tag === (e.launchTag ?? this.tag(w, e))) unresolvedCandidate = true;
        }
      }
    }
    if (unresolvedCandidate) fail('unavailable', 'Could not verify a potentially renamed session; retry');
    return undefined;
  }
  private async inspect(w: StoredWorkspace): Promise<WorkspaceInspection> {
    const rows = await this.opts.sessions.list();
    const entries: WorkspaceInspection['entries'] = [];
    const claimed = new Set<string>(), known = new Map<string, SavedSessionDescription>();
    for (const e of w.entries) {
      try {
        const live = await this.matching(w, e, rows, claimed, known);
        if (live) claimed.add(live.name);
        entries.push({ entryId: e.id, session: e.session, status: live ? 'running' : e.resume ? 'resume' : 'fresh',
          ...(live ? { actualSession: live.name } : {}), ...(e.resume ? { resume: e.resume } : {}) });
      } catch (err) { entries.push({ entryId: e.id, session: e.session, status: 'unavailable', detail: message(err) }); }
    }
    return { workspaceId: w.id, revision: w.revision, entries };
  }
  private async restore(state: State, w: StoredWorkspace, allowFresh: boolean, agentEvents?: boolean): Promise<WorkspaceRestore> {
    const result: WorkspaceRestore = { workspaceId: w.id, revision: w.revision, entries: [], mapping: {}, layout: w.layout };
    const rows = await this.opts.sessions.list();
    const claimed = new Set<string>(), known = new Map<string, SavedSessionDescription>();
    for (const e of w.entries) {
      try {
        const live = await this.matching(w, e, rows, claimed, known);
        if (!live && !e.resume && e.preset !== 'zsh' && !allowFresh) fail('unavailable', 'Exact resume is unavailable; explicitly allow a fresh session');
        const tag = this.tag(w, e);
        const baseName = 'issues' in w ? e.lastSession ?? e.session : e.session;
        const started = live ? { name: live.name, reused: true, identity: live.identity } : await this.opts.sessions.startSaved({ name: launchName(baseName), root: e.root, subpath: e.path,
          preset: e.preset, resume: e.resume, tag, agentEvents: agentEvents ?? e.agentEvents, reuseTagged: false });
        claimed.add(started.name);
        e.lastSession = started.name;
        if ('issues' in w && !live) e.launchTag = tag;
        if (started.identity) {
          e.identity = started.identity;
          delete e.unconfirmedStart;
        } else {
          if ('issues' in w) e.unconfirmedStart = true;
          try {
            const d = await this.opts.sessions.describeSaved(started.name);
            if (d.tag === tag && (!e.resume || d.resume?.id === e.resume.id)) {
              e.identity = d.identity; delete e.unconfirmedStart;
            }
          } catch { /* Следующий успешный снимок сверит launch-tag и поколение. */ }
        }
        Object.defineProperty(result.mapping, e.id, { value: started.name, enumerable: true, writable: true });
        result.entries.push({ entryId: e.id, session: started.name, status: started.reused ? 'reused' : e.resume ? 'resumed' : 'created' });
        // Каждая удача фиксируется отдельно: следующий отказ не отменяет запущенное.
        await this.save(state);
      } catch (err) {
        if (Object.hasOwn(result.mapping, e.id)) result.entries[result.entries.length - 1].detail = `Session started; persistence failed: ${message(err)}`;
        else result.entries.push({ entryId: e.id, status: 'failed', detail: message(err) });
      }
    }
    return result;
  }
  async checkpoint(change?: SessionChange): Promise<void> {
    await this.serialized(async () => {
      try {
        const state = await this.load();
        await this.captureAutomatic(state, change);
        this.autosaveError = undefined;
      } catch (err) { this.autosaveError = message(err); throw err; }
    });
  }

  private async captureAutomatic(state: State, change?: SessionChange, layout?: AutosaveLayout): Promise<void> {
    if (change && change.type !== 'create') {
      let changed = false;
      for (const slot of ['current', 'recovery'] as const) {
        const snapshot = state[slot];
        if (!snapshot || !applySessionChange(snapshot, change, slot === 'recovery')) continue;
        if (!summary(snapshot).count) delete state[slot];
        changed = true;
      }
      if (changed) await this.save(state);
    }
    const previous = state.current;
    const before = JSON.stringify([previous, state.recovery]);
    const rows = await this.opts.sessions.list();
    const entries: StoredEntry[] = [], issues: AutomaticSnapshot['issues'] = [];
    const live = new Set(rows.map(r => r.name));
    const generations = new Map<string, string>();
    const priorUnavailable = previous ? unavailableIssues(previous) : [];
    const priorSessions = new Map(previous?.entries.map(e => [sessionGeneration(e.identity), e]));
    const selected = rows.slice(0, AUTOSAVE_LIMIT);
    // Ограничиваем число одновременных обходов tmux/файлов бесед.
    for (let n = 0; n < selected.length; n += 4) {
      const batch = await Promise.all(selected.slice(n, n + 4).map(async row => {
        const name = row.name;
        const old = previous?.entries.find(e => e.session === name);
        let generation: string | undefined;
        try {
          if (!name.trim() || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) throw new Error('Unsupported tmux session name');
          const d = await this.opts.sessions.describeSaved(name, { paneMetadataOnly: true });
          generation = d.identity;
          const sessionKey = sessionGeneration(generation);
          const priorSession = priorSessions.get(sessionKey);
          const priorPane = priorSession?.identity === generation ? priorSession : undefined;
          generations.set(name, sessionKey);
          const location = await this.location(d.cwd);
          const fresh = d.preset === 'zsh' ? undefined : await this.resume(row.name);
          const observed = createHash('sha256').update(row.command ?? '').digest('hex');
          const retained = priorPane?.resume && (priorPane.preset === d.preset || (!d.preset && priorPane.observed === observed)) ? priorPane.resume : undefined;
          const launchResume = d.launchIdentity === generation && d.resume?.provider === d.preset ? d.resume : undefined;
          const resume = fresh ?? retained ?? launchResume;
          if (!await this.unchanged(d)) throw new Error('Session changed during autosave');
          const preset = resume?.provider ?? d.preset ?? 'zsh';
          const resolvedIssue = priorUnavailable.find(i => i.identity ? sessionGeneration(i.identity) === sessionKey : i.session === name);
          const entry: StoredEntry = { id: priorSession?.id ?? resolvedIssue?.entryId ?? randomUUID(), session: row.name, ...location, identity: d.identity, preset, observed,
            ...(resume ? { resume } : {}), ...(d.agentEvents === undefined ? {} : { agentEvents: d.agentEvents }) };
          const issue = preset === 'zsh' && (!d.preset || d.commandHash) ? 'Only the shell and working directory can be restored for this program' : undefined;
          return { entry, tag: d.tag, verifiedResume: fresh ?? launchResume, issue: issue ? { entryId: entry.id, session: name, detail: issue } : undefined };
        } catch (err) {
          const entry = old && (!generation || old.identity === generation) ? { ...old, unverified: true } : undefined;
          const label = name.length <= 256 && name.trim() && !/[\x00-\x1f\x7f]/.test(name) ? name : name.slice(0, 200).replace(/[\x00-\x1f\x7f]/g, '?') + '…';
          const prior = priorUnavailable.find(i => i.session === label && (!generation || !i.identity || sessionGeneration(i.identity) === sessionGeneration(generation)));
          const logical = generation ? priorSessions.get(sessionGeneration(generation)) : undefined;
          const entryId = entry?.id ?? logical?.id ?? prior?.entryId ?? randomUUID();
          return { entry, issue: { entryId, session: label, detail: message(err).slice(0, 1024), identity: generation ?? prior?.identity } };
        }
      }));
      for (const r of batch) {
        if (r.entry) {
          entries.push(r.entry);
          if (state.recovery && 'tag' in r) this.reconcileRecovery(state.recovery, r.entry, r.tag, r.verifiedResume);
        }
        if (r.issue) issues.push(r.issue);
      }
    }
    const observed = new Set(generations.values());
    // Имя могло поменяться, пока агент был выключен. Сначала ищем то же
    // поколение во всём перечне, затем проверяем исчезновение/переиспользование имени.
    const missing = previous?.entries.filter(e => !observed.has(sessionGeneration(e.identity)) && (!live.has(e.session) || generations.has(e.session))) ?? [];
    const missingIssue = priorUnavailable.some(i => !(i.identity && observed.has(sessionGeneration(i.identity)))
      && (!live.has(i.session) || (i.identity && generations.has(i.session))));
    const allGone = previous && missing.length > 0 && missing.length === previous.entries.length;
    const protect = previous && ((missing.length && (this.initialCapture || !rows.length || allGone || missing.some(e => e.unverified))) || missingIssue);
    if (protect) {
      if (state.recovery) mergeRecovery(state.recovery, previous);
      else state.recovery = previous;
    }
    if (!rows.length) delete state.current;
    else {
      const base = protect ? undefined : state.current;
      const now = Date.now();
      const next: AutomaticSnapshot = { id: base?.id ?? randomUUID(), revision: base?.revision ?? 1, name: 'Autosave',
        createdAt: base?.createdAt ?? now, updatedAt: base?.updatedAt ?? now, entries,
        layout: checkpointLayout(entries, previous?.layout, layout), issues, overflow: rows.length - selected.length };
      if (base && JSON.stringify(next) !== JSON.stringify(base)) { next.revision = nextRevision(base); next.updatedAt = now; }
      state.current = next;
    }
    if (JSON.stringify([state.current, state.recovery]) !== before) await this.save(state);
    this.initialCapture = false;
  }

  /** Подтверждение запуска и текущий снимок попадают в один fsync. После второго
   *  сбоя mergeRecovery узнает уже запущенную запись по поколению. */
  private reconcileRecovery(copy: AutomaticSnapshot, live: StoredEntry, tag?: string, verifiedResume?: ResumeDescriptor): void {
    const saved = copy.entries.find(e => {
      const ownLaunch = tag === (e.launchTag ?? this.tag(copy, e));
      // При повторном выборе обычной оболочки достаточно той же tmux-сессии
      // и каталога. Для программы на другой панели нужна та же подтверждённая беседа.
      const sameWork = (e.preset === 'zsh' || !!e.resume) && sessionGeneration(e.identity) === sessionGeneration(live.identity);
      const generationMatches = e.identity === live.identity || sameWork || (e.unconfirmedStart && ownLaunch);
      return generationMatches && e.root === live.root && e.path === live.path && e.preset === live.preset
        && (!e.resume || (e.resume.provider === verifiedResume?.provider && e.resume.id === verifiedResume.id));
    });
    if (saved) {
      saved.identity = live.identity;
      saved.lastSession = live.session;
      delete saved.unconfirmedStart;
    }
  }

  async refreshResumes(): Promise<void> {
    await this.serialized(async () => {
      const state = await this.load();
      let changed = false;
      for (const w of state.workspaces) {
        let updated = false;
        for (const e of w.entries) {
          // /new в том же процессе не меняет сохранённую беседу: дозахватываем
          // только ID сессии, у которой при сохранении ещё не было транскрипта.
          if (e.resume || (e.preset !== 'claude' && e.preset !== 'codex')) continue;
          try {
            const d = await this.opts.sessions.describeSaved(e.lastSession ?? e.session);
            if (d.identity !== e.identity || await fsp.realpath(d.cwd) !== await this.directory(e.root, e.path)) continue;
            const resume = await this.resume(d.name);
            if (!await this.unchanged(d)) continue;
            if (resume?.provider === e.preset) { e.resume = resume; updated = true; }
          } catch {}
        }
        if (updated) { w.revision = nextRevision(w); w.updatedAt = Date.now(); changed = true; }
      }
      if (changed) await this.save(state);
    });
  }
  private async prepareDir(): Promise<void> {
    try {
      await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const st = await fsp.lstat(this.dir);
      if (!st.isDirectory() || st.isSymbolicLink()) fail('storage', 'Workbench directory is not a private directory');
      await fsp.chmod(this.dir, 0o700);
    } catch (err) { if (err instanceof WorkbenchError) throw err; fail('storage', `Cannot open workbench storage: ${message(err)}`); }
  }
  private async load(): Promise<State> {
    await this.prepareDir();
    try {
      const file = await fsp.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: string;
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_STORE_BYTES) fail('storage', 'Workbench state exceeds storage limit');
        data = await file.readFile('utf8');
      } finally { await file.close(); }
      return decodeState(JSON.parse(data));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, projects: [], tasks: [], workspaces: [] };
      if (err instanceof WorkbenchError) throw err;
      fail('storage', `Cannot read workbench state: ${message(err)}`);
    }
  }
  private async save(state: State): Promise<void> {
    decodeState(state);
    const data = JSON.stringify(state);
    if (Buffer.byteLength(data) > MAX_STORE_BYTES) fail('limit', 'Workbench storage limit reached');
    const tmp = path.join(this.dir, `.state-${randomUUID()}.tmp`);
    try {
      await this.prepareDir();
      const file = await fsp.open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(data, 'utf8'); await file.sync(); } finally { await file.close(); }
      await fsp.rename(tmp, this.file);
      const directory = await fsp.open(this.dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (err) { fail('storage', `Cannot save workbench state: ${message(err)}`); }
    finally { await fsp.unlink(tmp).catch(() => {}); }
  }
}

function launchName(raw: string): string { return raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'workspace'; }
function decodeState(value: unknown): State {
  const s = value as State;
  if (!s || s.version !== 1 || !Array.isArray(s.projects) || s.projects.length > WORKBENCH_LIMITS.projects || !Array.isArray(s.tasks) || s.tasks.length > WORKBENCH_LIMITS.tasks || !Array.isArray(s.workspaces) || s.workspaces.length > WORKBENCH_LIMITS.workspaces) fail('storage', 'Unknown or invalid workbench state');
  const unique = (rows: { id: string }[]) => new Set(rows.map((r) => r.id)).size === rows.length;
  if (![s.projects, s.tasks, s.workspaces].every(unique)) fail('storage', 'Duplicate workbench IDs');
  for (const p of s.projects) {
    if (!validRecord(p) || typeof p.goal !== 'string' || !Array.isArray(p.launchers) || !parseWorkbenchRequest({ action: 'project-save', project: p })) fail('storage', 'Invalid stored project');
    delete p.branch; delete p.sessions;
  }
  for (const t of s.tasks) {
    if (!validRecord(t) || typeof t.description !== 'string' || !['todo', 'doing', 'review', 'done'].includes(t.status) || !parseWorkbenchRequest({ action: 'task-save', projectId: t.projectId, task: t }) || !s.projects.some((p) => p.id === t.projectId) || (t.baselineId !== undefined && !workbenchId(t.baselineId)) || t.hasBaseline !== (t.baselineId !== undefined)) fail('storage', 'Invalid stored task');
  }
  for (const w of [s.current, s.recovery]) {
    if (w === undefined) continue;
    if (!validRecord(w) || !Array.isArray(w.entries) || w.entries.length > AUTOSAVE_LIMIT || !Array.isArray(w.issues) || w.issues.length > AUTOSAVE_LIMIT || !Number.isSafeInteger(w.overflow) || w.overflow < 0 || w.issues.some(i => !i || typeof i.session !== 'string' || !i.session || i.session.length > 256 || typeof i.detail !== 'string' || i.detail.length > 1024)) fail('storage', 'Invalid automatic checkpoint');
    migrateIssueIds(w);
    if (w.issues.some(i => !workbenchId(i.entryId) || (i.identity !== undefined && (typeof i.identity !== 'string' || i.identity.length > 512))) || new Set(w.issues.map(i => i.entryId)).size !== w.issues.length || summary(w).count > AUTOSAVE_LIMIT) fail('storage', 'Invalid checkpoint issues');
    try {
      if (w.entries.length) parseWorkspace(w, AUTOSAVE_LIMIT, w === s.recovery);
      else if (!w.issues.length || JSON.stringify(w.layout) !== JSON.stringify(checkpointLayout([]))) fail('storage', 'Invalid empty checkpoint');
    } catch { fail('storage', 'Invalid automatic layout'); }
  }
  for (const w of [ ...s.workspaces, ...[s.current, s.recovery].filter((w): w is AutomaticSnapshot => !!w) ]) {
    if (s.workspaces.includes(w) && (!validRecord(w) || !parseWorkbenchRequest({ action: 'workspace-save', workspace: w }) || (w.projectId !== undefined && !s.projects.some((p) => p.id === w.projectId)))) fail('storage', 'Invalid stored workspace');
    for (const e of w.entries) {
      if ((e.launchTag !== undefined && (typeof e.launchTag !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,191}$/.test(e.launchTag))) || (e.unconfirmedStart !== undefined && typeof e.unconfirmedStart !== 'boolean') || (e.unverified !== undefined && typeof e.unverified !== 'boolean') || typeof e.root !== 'string' || !path.isAbsolute(e.root) || !workbenchSubpath(e.path) || !['zsh', 'claude', 'codex', 'opencode'].includes(e.preset) || typeof e.identity !== 'string' || !e.identity || e.identity.length > 512 || (e.resume !== undefined && (!validResume(e.resume) || e.resume.provider !== e.preset)) || (e.agentEvents !== undefined && typeof e.agentEvents !== 'boolean') || (e.lastSession !== undefined && (typeof e.lastSession !== 'string' || !e.lastSession || e.lastSession.length > 256 || /[\x00-\x1f\x7f]/.test(e.lastSession)))) fail('storage', 'Invalid saved session');
    }
  }
  return s;
}
function validRecord(v: { id: string; revision: number; createdAt: number; updatedAt: number }): boolean {
  return !!v && workbenchId(v.id) && Number.isSafeInteger(v.revision) && v.revision > 0 && Number.isSafeInteger(v.createdAt) && v.createdAt >= 0 && Number.isSafeInteger(v.updatedAt) && v.updatedAt >= 0;
}

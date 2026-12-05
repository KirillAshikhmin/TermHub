import './workbench.css';
import { mountAutosavePanel } from './autosave-panel';

import type { SessionInfo } from '@termhub/protocol/frames';
import type { ProjectLauncher, SavedLayout, SavedWorkspace, TaskStatus, WorkbenchProject, WorkbenchRequest, WorkbenchResult, WorkbenchTask, WorkbenchView, WorkspaceRestore } from '@termhub/protocol/workbench';
import type { DirGroup, Transport } from './transport';
import { t } from './i18n';
import { filesHash, repoHash, sfeedHash, sfilesHash, srepoHash, termHash } from './routes';
import { readManualOrder } from './session-sort';
import { sessionViewPref, setSessionViewPref } from './view-pref';
import { mountProjectReview } from './project-review';
import { applyRestoredWorkspace } from './workbench-layout';
import { negotiateCaps } from './capabilities';

export interface ProjectsOptions { projectId?: string; onRestore?: (restore: WorkspaceRestore) => void }
type ListResult = Extract<WorkbenchResult, { action: 'list'; ok: true }>;
type Success = Exclude<WorkbenchResult, { ok: false }>;
const STATUSES: TaskStatus[] = ['todo', 'doing', 'review', 'done'];
const VIEWS: WorkbenchView[] = ['chat', 'term', 'files', 'repo'];
const uid = (): string => `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node;
};
const button = (label: string, run: () => void): HTMLButtonElement => {
  const node = el('button', 'th-workbench__button', label); node.type = 'button'; node.addEventListener('click', run); return node;
};
const link = (label: string, href: string): HTMLAnchorElement => { const a = el('a', 'th-workbench__button', label); a.href = href; return a; };
const label = (key: string, field: HTMLElement): HTMLLabelElement => { const node = el('label', 'th-workbench__field'); node.append(el('span', '', t(key)), field); return node; };
const input = (name: string, value = '', maxLength = 4096): HTMLInputElement => { const node = el('input'); node.name = name; node.value = value; node.maxLength = maxLength; return node; };
const area = (name: string, value = '', maxLength = 16384): HTMLTextAreaElement => { const node = el('textarea'); node.name = name; node.value = value; node.maxLength = maxLength; node.rows = 3; return node; };
function select(name: string, values: Array<[string, string]>, value = ''): HTMLSelectElement {
  const node = el('select'); node.name = name;
  for (const [key, title] of values) { const option = el('option', '', title); option.value = key; node.append(option); }
  node.value = value; return node;
}
function check(key: string, checked = false): { label: HTMLLabelElement; field: HTMLInputElement } {
  const field = input(''); field.type = 'checkbox'; field.checked = checked;
  const box = el('label', 'th-workbench__check'); box.append(field, el('span', '', t(key))); return { label: box, field };
}
function errorText(error: unknown): string {
  if (error instanceof WorkbenchError) return [t(`workbench.${error.reason}`), error.detail].filter(Boolean).join(' ');
  return t('workbench.error');
}
class WorkbenchError extends Error { constructor(readonly reason: string, readonly detail = '') { super(reason); } }
const directory = (project: WorkbenchProject): string => project.path === '.' ? project.root : `${project.root.replace(/\/$/, '')}/${project.path}`;

export function mountProjects(root: HTMLElement, transport: Transport, options: ProjectsOptions = {}): () => void {
  let disposed = false, scene = 0;
  let data: ListResult = { ok: true, action: 'list', projects: [], tasks: [], workspaces: [] };
  let sessions: SessionInfo[] = [], dirs: DirGroup[] = [];
  let reviewCleanup: (() => void) | null = null;
  let autosave: ReturnType<typeof mountAutosavePanel> | undefined;
  const shell = el('section', 'th-workbench');
  const header = el('header', 'th-workbench__header');
  header.append(link(t('workbench.backToSessions'), '#/'), link(t('workbench.title'), '#/projects'));
  const status = el('p', 'th-workbench__status'); status.setAttribute('role', 'status');
  const error = el('p', 'th-workbench__error'); error.setAttribute('role', 'alert');
  const content = el('div', 'th-workbench__content'); shell.append(header, status, error, content); root.replaceChildren(shell);
  const guard = (): void => {
    if (disposed) throw new WorkbenchError('unavailable');
    if (transport.clientScope) throw new WorkbenchError('forbidden');
    if (navigator.onLine === false || transport.isStreaming === false) throw new WorkbenchError('offline');
  };
  const rpc = async (request: WorkbenchRequest): Promise<Success> => {
    guard(); const result = await transport.workbench(request); guard();
    if (!result.ok) throw new WorkbenchError(result.reason, result.detail);
    if (result.action !== request.action) throw new WorkbenchError('error');
    return result;
  };
  const startView = (): void => { autosave?.stop(); scene++; reviewCleanup?.(); reviewCleanup = null; content.replaceChildren(); error.textContent = ''; status.textContent = ''; };
  const mutate = (node: HTMLButtonElement, request: WorkbenchRequest, then: (result: Success) => void | Promise<void>): void => {
    if (node.disabled) return;
    const current = scene; node.disabled = true; error.textContent = '';
    void rpc(request).then(async (result) => { if (!disposed && current === scene) await then(result); })
      .catch((err: unknown) => { if (!disposed && current === scene) error.textContent = errorText(err); })
      .finally(() => { if (!disposed) node.disabled = false; });
  };
  const confirmButton = (key: string, action: (node: HTMLButtonElement) => void): HTMLButtonElement => {
    let armed = false;
    const node = button(t(key), () => { if (!armed) { armed = true; node.textContent = t('workbench.confirmDelete'); } else action(node); });
    return node;
  };
  const formActions = (form: HTMLFormElement, save: (node: HTMLButtonElement) => void): HTMLButtonElement => {
    const row = el('div', 'th-workbench__actions'); const submit = el('button', 'th-workbench__button th-workbench__button--primary', t('workbench.save')); submit.type = 'submit';
    row.append(submit, button(t('workbench.cancel'), render)); form.append(row);
    form.addEventListener('submit', (event) => { event.preventDefault(); if (form.reportValidity()) save(submit); }); return submit;
  };
  const sessionLinks = (session: string): HTMLElement => {
    const row = el('div', 'th-workbench__actions');
    for (const view of VIEWS) {
      const href = view === 'chat' ? sfeedHash(session) : view === 'files' ? sfilesHash(session, '') : view === 'repo' ? srepoHash(session, '') : termHash(session);
      const a = link(t(`workbench.view.${view}`), href);
      if (view === 'chat' || view === 'term') a.addEventListener('click', () => setSessionViewPref(session, view)); row.append(a);
    }
    return row;
  };

  function projectForm(project?: WorkbenchProject): void {
    startView(); content.append(el('h1', '', t(project ? 'workbench.editProject' : 'workbench.newProject')));
    const form = el('form', 'th-workbench__form');
    const name = input('name', project?.name, 160); name.required = true;
    const rootField = input('root', project?.root ?? dirs[0]?.root); rootField.required = true;
    const path = input('path', project?.path ?? '.'); path.required = true;
    const goal = area('goal', project?.goal);
    const roots = el('datalist'); roots.id = uid(); rootField.setAttribute('list', roots.id);
    for (const dir of dirs) { const option = el('option'); option.value = dir.root; roots.append(option); }
    form.append(label('workbench.name', name), label('workbench.root', rootField), roots, label('workbench.path', path), el('p', 'th-workbench__hint', t('workbench.pathHint')), label('workbench.goal', goal));
    const launchers = el('div', 'th-workbench__launchers');
    const rows: Array<{ node: HTMLElement; id: string; name: HTMLInputElement; preset: HTMLSelectElement; command: HTMLTextAreaElement; events: HTMLInputElement }> = [];
    const add = (launcher?: ProjectLauncher): void => {
      if (rows.length >= 20) return;
      const node = el('fieldset', 'th-workbench__launcher'); node.append(el('legend', '', t('workbench.launcher')));
      const title = input('launcher-label', launcher?.label, 160); title.required = true;
      const preset = select('preset', ['claude', 'codex', 'opencode', 'zsh'].map((value) => [value, value]), launcher?.preset ?? 'codex');
      const command = area('command', launcher?.command); const commandLabel = label('workbench.command', command);
      const events = check('workbench.agentEvents', launcher?.agentEvents === true);
      const update = (): void => { commandLabel.hidden = preset.value !== 'zsh'; events.label.hidden = preset.value !== 'claude'; };
      preset.addEventListener('change', update); update();
      const row = { node, id: launcher?.id ?? uid(), name: title, preset, command, events: events.field }; rows.push(row);
      node.append(label('workbench.name', title), label('workbench.preset', preset), commandLabel, events.label, button(t('workbench.removeLauncher'), () => { rows.splice(rows.indexOf(row), 1); node.remove(); })); launchers.append(node);
    };
    for (const launcher of project?.launchers ?? []) add(launcher);
    form.append(el('h2', '', t('workbench.launchers')), el('p', 'th-workbench__hint', t('workbench.commandHint')), launchers, button(t('workbench.addLauncher'), () => add()));
    formActions(form, (submit) => {
      const values: ProjectLauncher[] = rows.map((row) => ({ id: row.id, label: row.name.value.trim(), preset: row.preset.value as ProjectLauncher['preset'], ...(row.preset.value === 'zsh' && row.command.value.trim() ? { command: row.command.value } : {}), ...(row.preset.value === 'claude' ? { agentEvents: row.events.checked } : {}) }));
      mutate(submit, { action: 'project-save', project: { ...(project ? { id: project.id, revision: project.revision } : {}), name: name.value.trim(), root: rootField.value.trim(), path: path.value.trim(), goal: goal.value, launchers: values } }, async () => { await reload(); });
    }); content.append(form);
  }

  function taskForm(project: WorkbenchProject, task?: WorkbenchTask): void {
    startView(); content.append(el('h1', '', t(task ? 'workbench.editTask' : 'workbench.newTask')));
    const form = el('form', 'th-workbench__form'); const title = input('title', task?.title, 240); title.required = true;
    const description = area('description', task?.description, 32768);
    const session = select('session', [['', t('workbench.unassigned')], ...(project.sessions ?? []).map((name): [string, string] => [name, name])], task?.session ?? '');
    const state = select('status', STATUSES.map((value) => [value, t(`workbench.status.${value}`)]), task?.status ?? 'todo');
    form.append(label('workbench.taskTitle', title), label('workbench.description', description), label('workbench.session', session), label('workbench.taskStatus', state), el('p', 'th-workbench__hint', t('workbench.baselineHint')));
    formActions(form, (submit) => mutate(submit, { action: 'task-save', projectId: project.id, task: { ...(task ? { id: task.id, revision: task.revision } : {}), title: title.value.trim(), description: description.value, ...(session.value ? { session: session.value } : {}), status: state.value as TaskStatus } }, async () => { await reload(); })); content.append(form);
  }

  function workspaceForm(project?: WorkbenchProject, saved?: SavedWorkspace): void {
    startView(); content.append(el('h1', '', t(saved ? 'workbench.editWorkspace' : 'workbench.saveWorkspace')));
    const form = el('form', 'th-workbench__form'); const name = input('name', saved?.name ?? project?.name, 160); name.required = true;
    const mode = select('mode', [['single', t('workbench.single')], ['split', t('workbench.split')]], saved?.layout.mode ?? 'single');
    const ordered = [...sessions].filter((session) => !project || project.sessions?.includes(session.name));
    const previous = saved?.layout.order.map((id) => saved.entries.find((entry) => entry.id === id)?.session).filter((value): value is string => !!value) ?? readManualOrder();
    ordered.sort((a, b) => { const ai = previous.indexOf(a.name), bi = previous.indexOf(b.name); return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi); });
    const rows = el('div', 'th-workbench__workspace-rows');
    const values = new Map<HTMLElement, { id: string; session: string; selected: HTMLInputElement; active: HTMLInputElement; view: HTMLSelectElement; pane: HTMLInputElement }>();
    for (const session of ordered) {
      const id = saved?.entries.find((entry) => entry.session === session.name)?.id ?? uid();
      const node = el('fieldset', 'th-workbench__workspace-row'); node.dataset.workspaceEntry = id;
      const selected = input('selected'); selected.type = 'checkbox'; selected.checked = saved ? saved.entries.some((entry) => entry.id === id) : false;
      const title = el('label', 'th-workbench__check'); title.append(selected, el('strong', '', session.name));
      const active = input('active', id); active.type = 'radio'; active.checked = saved?.layout.active === id;
      const activeLabel = el('label', 'th-workbench__check'); activeLabel.append(active, el('span', '', t('workbench.active')));
      const view = select('view', VIEWS.map((value) => [value, t(`workbench.view.${value}`)]), saved?.layout.views[id] ?? sessionViewPref(session.name) ?? (/claude|codex/.test(session.command) ? 'chat' : 'term')); view.dataset.workspaceView = id;
      const pane = check('workbench.pane', saved?.layout.panes?.includes(id) === true); pane.field.name = 'pane';
      const up = button(t('workbench.up'), () => { const prev = node.previousElementSibling; if (prev) rows.insertBefore(node, prev); }); up.dataset.workspaceUp = id;
      const down = button(t('workbench.down'), () => { const next = node.nextElementSibling; if (next) rows.insertBefore(next, node); });
      node.append(title, label('workbench.viewLabel', view), activeLabel, pane.label, up, down); rows.append(node);
      values.set(node, { id, session: session.name, selected, active, view, pane: pane.field });
    }
    form.append(label('workbench.name', name), label('workbench.layout', mode), el('p', 'th-workbench__hint', t('workbench.workspaceHint')), rows);
    if (saved?.entries.some((entry) => !ordered.some((session) => session.name === entry.session))) form.append(el('p', 'th-workbench__hint', t('workbench.missingForSave')));
    formActions(form, (submit) => {
      const entries = [...rows.children].map((row) => values.get(row as HTMLElement)!).filter((row) => row.selected.checked);
      if (!entries.length || entries.length > 32) { error.textContent = t('workbench.selectSessions'); return; }
      const panes = entries.filter((row) => row.pane.checked).map((row) => row.id);
      if (mode.value === 'split' && (!panes.length || panes.length > 4)) { error.textContent = t('workbench.selectPanes'); return; }
      const layout: SavedLayout = { mode: mode.value as SavedLayout['mode'], order: entries.map((row) => row.id), active: entries.find((row) => row.active.checked)?.id ?? entries[0]!.id, views: Object.fromEntries(entries.map((row) => [row.id, row.view.value as WorkbenchView])), ...(mode.value === 'split' ? { panes } : {}) };
      mutate(submit, { action: 'workspace-save', workspace: { ...(saved ? { id: saved.id, revision: saved.revision } : {}), ...(project ? { projectId: project.id } : saved?.projectId ? { projectId: saved.projectId } : {}), name: name.value.trim(), entries: entries.map((row) => ({ id: row.id, session: row.session })), layout } }, async () => { await reload(); });
    }); content.append(form);
  }

  function inspectWorkspace(workspace: SavedWorkspace, trigger: HTMLButtonElement): void {
    mutate(trigger, { action: 'workspace-inspect', workspaceId: workspace.id }, (result) => {
      if (result.action !== 'workspace-inspect') return;
      startView(); content.append(el('h1', '', workspace.name), el('p', 'th-workbench__hint', t('workbench.restoreHint')));
      const rows = el('div', 'th-workbench__workspace-rows');
      for (const entry of result.inspection.entries) {
        const row = el('article', 'th-workbench__card');
        row.append(el('strong', '', entry.session), el('p', '', t(`workbench.inspect.${entry.status}`)));
        if (entry.actualSession) row.append(el('p', '', entry.actualSession));
        if (entry.resume) row.append(el('code', '', `${entry.resume.provider}: ${entry.resume.id}`));
        if (entry.detail) row.append(el('p', 'th-workbench__error', entry.detail)); rows.append(row);
      }
      const fresh = check('workbench.allowFresh');
      const outcomes = el('div', 'th-workbench__restore-results');
      const restore = button(t('workbench.restore'), () => mutate(restore, { action: 'workspace-restore', workspaceId: workspace.id, revision: result.inspection.revision, allowFresh: fresh.field.checked }, (answer) => {
        if (answer.action !== 'workspace-restore') return;
        outcomes.replaceChildren();
        for (const entry of answer.restore.entries) {
          const row = el('article', 'th-workbench__card'); row.dataset.restoreStatus = entry.status;
          const name = workspace.entries.find((saved) => saved.id === entry.entryId)?.session ?? entry.entryId;
          row.append(el('strong', '', name), el('p', '', t(`workbench.restored.${entry.status}`)));
          if (entry.session) row.append(el('p', '', `${name} → ${entry.session}`));
          if (entry.detail) row.append(el('p', 'th-workbench__error', entry.detail)); outcomes.append(row);
        }
        if (Object.keys(answer.restore.mapping).length) {
          const open = button(t('workbench.openWorkspace'), () => { if (options.onRestore) options.onRestore(answer.restore); else applyRestoredWorkspace(answer.restore, transport); }); open.dataset.workspaceOpen = ''; outcomes.append(open);
        }
      }));
      restore.dataset.workspaceRestore = ''; content.append(rows, fresh.label, restore, button(t('workbench.back'), render), outcomes);
    });
  }

  function renderWorkspaces(project?: WorkbenchProject): void {
    const section = el('section', 'th-workbench__section'); const head = el('div', 'th-workbench__sectionhead');
    head.append(el('h2', '', t('workbench.workspaces')), button(t('workbench.saveWorkspace'), () => workspaceForm(project))); section.append(head);
    const rows = data.workspaces.filter((workspace) => !project || workspace.projectId === project.id);
    if (!rows.length) section.append(el('p', 'th-workbench__hint', t('workbench.noWorkspaces')));
    for (const workspace of rows) {
      const card = el('article', 'th-workbench__card'); card.append(el('h3', '', workspace.name), el('p', '', workspace.layout.order.map((id) => workspace.entries.find((entry) => entry.id === id)?.session ?? id).join(' · ')));
      const inspect = button(t('workbench.inspectWorkspace'), () => inspectWorkspace(workspace, inspect)); inspect.dataset.workspaceInspect = workspace.id;
      const edit = button(t('workbench.edit'), () => workspaceForm(project, workspace)); edit.dataset.workspaceEdit = workspace.id;
      const remove = confirmButton('workbench.delete', (node) => mutate(node, { action: 'workspace-delete', workspaceId: workspace.id, revision: workspace.revision }, async () => { await reload(); }));
      const actions = el('div', 'th-workbench__actions'); actions.append(inspect, edit, remove); card.append(actions); section.append(card);
    }
    content.append(section);
  }

  function renderProject(project: WorkbenchProject): void {
    const overview = el('article', 'th-workbench__project'); overview.dataset.projectId = project.id;
    const top = el('div', 'th-workbench__sectionhead'); const edit = button(t('workbench.editProject'), () => projectForm(project)); edit.dataset.projectEdit = '';
    top.append(el('h1', '', project.name), edit, confirmButton('workbench.deleteProject', (node) => mutate(node, { action: 'project-delete', projectId: project.id, revision: project.revision }, async () => { options.projectId = undefined; location.hash = '#/projects'; await reload(); })));
    overview.append(top, el('p', 'th-workbench__path', directory(project)), el('p', '', t('workbench.branch', { branch: project.branch ?? t('workbench.noBranch') })), el('p', 'th-workbench__goal', project.goal || t('workbench.noGoal')));
    const dirLinks = el('div', 'th-workbench__actions'); dirLinks.append(link(t('workbench.view.files'), filesHash(project.root, project.path === '.' ? '' : project.path)), link(t('workbench.view.repo'), repoHash(project.root, project.path === '.' ? '' : project.path))); overview.append(dirLinks); content.append(overview);
    const live = el('section', 'th-workbench__section'); live.append(el('h2', '', t('workbench.sessions')));
    for (const name of project.sessions ?? []) { const row = el('article', 'th-workbench__card'); row.dataset.projectSession = name; row.append(el('h3', '', name), sessionLinks(name)); live.append(row); }
    if (!project.sessions?.length) live.append(el('p', 'th-workbench__hint', t('workbench.noSessions'))); content.append(live);
    const launches = el('section', 'th-workbench__section'); launches.append(el('h2', '', t('workbench.launchers')));
    const selected: Array<{ launcher: ProjectLauncher; field: HTMLInputElement }> = [];
    const launchResults = el('div', 'th-workbench__launch-results');
    const launch = (launcher: ProjectLauncher, node: HTMLButtonElement): void => mutate(node, { action: 'run-launch', projectId: project.id, launcherId: launcher.id, revision: project.revision }, (result) => { if (result.action === 'run-launch') launchResults.append(link(result.session, termHash(result.session))); });
    for (const launcher of project.launchers) {
      const row = el('article', 'th-workbench__card'); const choose = input('launch'); choose.type = 'checkbox'; const choice = el('label', 'th-workbench__check'); choice.append(choose, el('strong', '', `${launcher.label} · ${launcher.preset}`));
      selected.push({ launcher, field: choose }); row.append(choice);
      if (launcher.command) { const command = el('pre', 'th-workbench__command', launcher.command); command.dataset.launchCommand = ''; row.append(command); }
      const start = button(t('workbench.runLauncher'), () => launch(launcher, start)); start.dataset.launchId = launcher.id; row.append(start); launches.append(row);
    }
    if (selected.length > 1) {
      const many = button(t('workbench.runSelected'), () => {
        const current = scene; many.disabled = true; error.textContent = '';
        void (async () => {
          for (const row of selected.filter((item) => item.field.checked)) {
            if (disposed || current !== scene) break;
            try { const result = await rpc({ action: 'run-launch', projectId: project.id, launcherId: row.launcher.id, revision: project.revision }); if (!disposed && current === scene && result.action === 'run-launch') launchResults.append(link(result.session, termHash(result.session))); }
            catch (err) { if (!disposed && current === scene) launchResults.append(el('p', 'th-workbench__error', `${row.launcher.label}: ${errorText(err)}`)); }
          }
        })().finally(() => { many.disabled = false; });
      }); launches.append(many);
    }
    launches.append(launchResults); content.append(launches);
    const tasks = el('section', 'th-workbench__section'); const head = el('div', 'th-workbench__sectionhead'); head.append(el('h2', '', t('workbench.tasks')), button(t('workbench.newTask'), () => taskForm(project))); tasks.append(head);
    const board = el('div', 'th-workbench__board');
    for (const state of STATUSES) {
      const column = el('section', 'th-workbench__column'); column.append(el('h3', '', t(`workbench.status.${state}`)));
      for (const task of data.tasks.filter((item) => item.projectId === project.id && item.status === state)) {
        const card = el('article', 'th-workbench__card'); card.dataset.taskId = task.id;
        card.append(el('h4', '', task.title), el('p', 'th-workbench__description', task.description));
        if (task.session) card.append(link(task.session, sfeedHash(task.session)));
        const actions = el('div', 'th-workbench__actions'); actions.append(button(t('workbench.edit'), () => taskForm(project, task)));
        if (!task.hasBaseline) { const start = button(t('workbench.startTask'), () => mutate(start, { action: 'task-start', projectId: project.id, taskId: task.id, revision: task.revision }, async () => { await reload(); })); start.dataset.taskStart = task.id; actions.append(start); }
        else { const review = button(t('workbench.review'), () => { startView(); reviewCleanup = mountProjectReview(content, transport, { project, task, onBack: render }); }); review.dataset.taskReview = task.id; actions.append(review); }
        actions.append(confirmButton('workbench.delete', (node) => mutate(node, { action: 'task-delete', projectId: project.id, taskId: task.id, revision: task.revision }, async () => { await reload(); }))); card.append(actions); column.append(card);
      }
      board.append(column);
    }
    tasks.append(board); content.append(tasks); renderWorkspaces(project);
  }

  function render(): void {
    if (disposed) return; startView();
    if (transport.clientScope) { error.textContent = t('workbench.forbidden'); return; }
    const selected = options.projectId ? data.projects.find((project) => project.id === options.projectId) : undefined;
    if (options.projectId && !selected) { error.textContent = t('workbench.not-found'); return; }
    if (selected) { renderProject(selected); return; }
    const top = el('div', 'th-workbench__sectionhead'); top.append(el('h1', '', t('workbench.title')), button(t('workbench.newProject'), () => projectForm())); content.append(top);
    const autoRoot = el('section'); content.append(autoRoot);
    autosave = mountAutosavePanel(autoRoot, transport, 'projects'); void autosave.refresh();
    const cards = el('div', 'th-workbench__cards');
    for (const project of data.projects) {
      const card = el('article', 'th-workbench__card'); card.dataset.projectId = project.id;
      card.append(link(project.name, `#/project/${encodeURIComponent(project.id)}`), el('p', 'th-workbench__path', directory(project)), el('p', '', project.goal), el('p', '', t('workbench.branch', { branch: project.branch ?? t('workbench.noBranch') }))); cards.append(card);
    }
    if (!data.projects.length) cards.append(el('p', '', t('workbench.noProjects'))); content.append(cards); renderWorkspaces();
  }

  async function reload(): Promise<void> {
    const current = scene; status.textContent = t('workbench.loading'); error.textContent = '';
    try {
      // null/undefined до первого list ещё не подтверждает права владельца.
      sessions = await transport.list(); guard();
      if (!(await negotiateCaps(transport)).includes('workbench')) throw new WorkbenchError('unavailable');
      const [result, groups] = await Promise.all([rpc({ action: 'list' }), transport.dirs().catch(() => [])]);
      if (disposed || current !== scene) return;
      if (result.action !== 'list') throw new WorkbenchError('error');
      data = result; dirs = groups; render();
    } catch (err) { if (!disposed && current === scene) { status.textContent = ''; error.textContent = errorText(err); } }
  }
  const refresh = button(t('workbench.refresh'), () => void reload()); header.append(refresh);
  void reload();
  return () => { disposed = true; autosave?.stop(); scene++; reviewCleanup?.(); };
}

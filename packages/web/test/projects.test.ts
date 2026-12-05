// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchProject, WorkbenchRequest, WorkbenchResult, SavedWorkspace } from '@termhub/protocol/workbench';

import { mountProjects } from '../src/projects';
import type { Transport } from '../src/transport';
import { t } from '../src/i18n';
import { negotiateCaps } from '../src/capabilities';

const project: WorkbenchProject = { id: 'p1', revision: 3, name: 'TermHub', root: '/projects', path: 'TermHub', goal: 'Keep it usable', launchers: [{ id: 'check', label: 'Tests', preset: 'zsh', command: 'npm test' }], createdAt: 1, updatedAt: 2, branch: 'main', sessions: ['work', 'app'] };
const workspace: SavedWorkspace = { id: 'w1', revision: 2, name: 'Focus', projectId: 'p1', entries: [{ id: 'stable-work', session: 'work', root: '/projects', path: 'TermHub', preset: 'codex' }, { id: 'stable-app', session: 'app', root: '/projects', path: 'TermHub', preset: 'zsh' }], layout: { mode: 'split', order: ['stable-work', 'stable-app'], active: 'stable-work', views: { 'stable-work': 'chat', 'stable-app': 'term' }, panes: ['stable-work', 'stable-app'] }, createdAt: 1, updatedAt: 2 };
let root: HTMLElement;
let requests: WorkbenchRequest[];
let transport: Transport;
let handler: (request: WorkbenchRequest) => WorkbenchResult | Promise<WorkbenchResult>;
beforeEach(() => {
  document.body.replaceChildren(); localStorage.clear();
  root = document.createElement('div'); document.body.append(root); requests = [];
  handler = (req) => req.action === 'list' ? { ok: true, action: 'list', projects: [structuredClone(project)], tasks: [], workspaces: [structuredClone(workspace)] } : { ok: false, reason: 'invalid', detail: 'Unexpected action' };
  transport = {
    mode: 'lan', storageKey: 'lan:https://host.test', clientScope: null,
    capabilities: async () => ['workbench'],
    list: async () => ['work', 'app', 'work-other'].map((name) => ({ name, path: name === 'work-other' ? '/elsewhere' : '/projects/TermHub', command: name === 'app' ? 'zsh' : 'codex', title: '', activityTs: 1, attached: 0, bell: false })),
    dirs: async () => [{ root: '/projects', dirs: ['TermHub'] }],
    workbench: async (req: WorkbenchRequest) => { requests.push(req); return handler(req); },
  } as unknown as Transport;
});
afterEach(() => vi.restoreAllMocks());
const ready = async (): Promise<void> => { await vi.waitFor(() => expect(root.querySelector('[data-project-id="p1"]')).not.toBeNull()); };
const click = (selector: string): void => (root.querySelector(selector) as HTMLButtonElement).click();

describe('проекты и сохранённые пространства', () => {
  it('показывает проверенный каталог, ветку, цель и только связанные сервером сессии', async () => {
    const off = mountProjects(root, transport, { projectId: 'p1' }); await ready();
    expect(root.textContent).toContain('/projects/TermHub'); expect(root.textContent).toContain('main'); expect(root.textContent).toContain('Keep it usable');
    expect(root.querySelectorAll('[data-project-session]')).toHaveLength(2);
    expect(root.querySelector('[data-project-session="work-other"]')).toBeNull();
    expect(root.querySelector('a[href="#/sfeed/work"]')).not.toBeNull();
    expect(root.querySelector('a[href="#/sfiles/work/"]')).not.toBeNull();
    off();
  });

  it('редактирование отправляет revision и не теряет набранное при конфликте', async () => {
    const off = mountProjects(root, transport, { projectId: 'p1' }); await ready(); click('[data-project-edit]');
    const name = root.querySelector('input[name="name"]') as HTMLInputElement; name.value = 'My edit';
    handler = () => ({ ok: false, reason: 'conflict', detail: 'Changed on another device' });
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain(t('workbench.conflict')));
    expect(requests.at(-1)).toMatchObject({ action: 'project-save', project: { id: 'p1', revision: 3, name: 'My edit', launchers: [{ id: 'check', command: 'npm test' }] } });
    expect(name.value).toBe('My edit'); off();
  });

  it('гость после первого list не читает даже список проектов', async () => {
    transport = { ...transport, list: async () => { Object.assign(transport, { clientScope: { session: 'shared', write: true, files: true } }); return []; } };
    const off = mountProjects(root, transport);
    await vi.waitFor(() => expect(root.textContent).toContain(t('workbench.forbidden')));
    expect(requests).toEqual([]); off();
  });

  it('прямой маршрут на старом агенте не посылает неподдерживаемый workbench RPC', async () => {
    await negotiateCaps({ ...transport });
    Object.assign(transport, { capabilities: async () => [] });
    const off = mountProjects(root, transport, { projectId: 'p1' });
    await vi.waitFor(() => expect(root.textContent).toContain(t('workbench.unavailable')));
    expect(requests).toEqual([]); off();
  });

  it('запускает выбранный шаблон только после показа команды и явного нажатия', async () => {
    const base = handler;
    handler = (req) => req.action === 'run-launch' ? { ok: true, action: 'run-launch', session: 'tests-2' } : base(req);
    const off = mountProjects(root, transport, { projectId: 'p1' }); await ready();
    expect(root.querySelector('[data-launch-command]')?.textContent).toBe('npm test');
    expect(requests.some((req) => req.action === 'run-launch')).toBe(false);
    click('[data-launch-id="check"]');
    await vi.waitFor(() => expect(root.querySelector('a[href="#/term/tests-2"]')).not.toBeNull());
    expect(requests.at(-1)).toEqual({ action: 'run-launch', projectId: 'p1', launcherId: 'check', revision: 3 }); off();
  });

  it('редактор workspace сохраняет стабильные entry IDs, порядок, активную панель и виды', async () => {
    const off = mountProjects(root, transport, { projectId: 'p1' }); await ready(); click('[data-workspace-edit="w1"]');
    click('[data-workspace-up="stable-app"]');
    const active = root.querySelector('[data-workspace-entry="stable-app"] input[name="active"]') as HTMLInputElement; active.checked = true;
    const view = root.querySelector('select[data-workspace-view="stable-app"]') as HTMLSelectElement; view.value = 'files';
    handler = () => ({ ok: false, reason: 'conflict', detail: '' });
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(requests.at(-1)?.action).toBe('workspace-save'));
    expect(requests.at(-1)).toMatchObject({ action: 'workspace-save', workspace: { id: 'w1', revision: 2, entries: [{ id: 'stable-app', session: 'app' }, { id: 'stable-work', session: 'work' }], layout: { mode: 'split', order: ['stable-app', 'stable-work'], active: 'stable-app', views: { 'stable-work': 'chat', 'stable-app': 'files' }, panes: ['stable-app', 'stable-work'] } } });
    off();
  });

  it('restore требует preview и явное действие, показывает partial result и отдаёт точное mapping', async () => {
    const base = handler;
    handler = (req) => {
      if (req.action === 'workspace-inspect') return { ok: true, action: req.action, inspection: { workspaceId: 'w1', revision: 5, entries: [{ entryId: 'stable-work', session: 'work', status: 'resume', resume: { provider: 'codex', id: 'exact-id' } }, { entryId: 'stable-app', session: 'app', status: 'fresh' }] } };
      if (req.action === 'workspace-restore') return { ok: true, action: req.action, restore: { workspaceId: 'w1', revision: 5, mapping: { 'stable-work': 'work-restored' }, layout: workspace.layout, entries: [{ entryId: 'stable-work', status: 'resumed', session: 'work-restored' }, { entryId: 'stable-app', status: 'failed', detail: 'Directory unavailable' }] } };
      return base(req);
    };
    const open = vi.fn(); const off = mountProjects(root, transport, { projectId: 'p1', onRestore: open }); await ready();
    click('[data-workspace-inspect="w1"]');
    await vi.waitFor(() => expect(root.textContent).toContain('exact-id'));
    expect(requests.some((req) => req.action === 'workspace-restore')).toBe(false);
    click('[data-workspace-restore]');
    await vi.waitFor(() => expect(root.querySelector('[data-restore-status="failed"]')?.textContent).toContain('Directory unavailable'));
    expect(requests.at(-1)).toEqual({ action: 'workspace-restore', workspaceId: 'w1', revision: 5, allowFresh: false });
    expect(open).not.toHaveBeenCalled(); click('[data-workspace-open]');
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ mapping: { 'stable-work': 'work-restored' }, layout: workspace.layout })); off();
  });

  it('task-start сохраняет baseline только по кнопке и использует ревизию показанной задачи', async () => {
    const task = { id: 't1', projectId: 'p1', revision: 7, title: 'Fix bug', description: '', status: 'todo' as const, createdAt: 1, updatedAt: 1, hasBaseline: false, session: 'work' };
    handler = (req) => req.action === 'task-start' ? { ok: true, action: req.action, task: { ...task, revision: 8, status: 'doing', hasBaseline: true } } : { ok: true, action: 'list', projects: [project], tasks: [task], workspaces: [] };
    const off = mountProjects(root, transport, { projectId: 'p1' }); await ready();
    expect(requests.some((req) => req.action === 'task-start')).toBe(false); click('[data-task-start="t1"]');
    await vi.waitFor(() => expect(requests.some((req) => req.action === 'task-start')).toBe(true));
    expect(requests.find((req) => req.action === 'task-start')).toEqual({ action: 'task-start', projectId: 'p1', taskId: 't1', revision: 7 }); off();
  });
});

it('показывает состояние автоматического снимка без ручного пространства', async () => {
  transport = { ...transport, capabilities: async () => ['workbench','autosave'] };
  const previous = handler;
  handler = (req) => req.action === 'autosave-status'
    ? { ok:true,action:req.action,autosave:{current:{id:'auto',revision:1,updatedAt:10,count:2,issues:[],overflow:0}} } : previous(req);
  const off = mountProjects(root, transport);
  await vi.waitFor(() => expect(root.querySelector('[data-autosave-restore]')).not.toBeNull()); off();
});

/** Общие данные хранятся на агенте; доступ к этому RPC разрешён только владельцу. */
export type WorkbenchPreset = 'zsh' | 'claude' | 'codex' | 'opencode';
export type WorkbenchView = 'chat' | 'term' | 'files' | 'repo';
export interface ResumeDescriptor { provider: 'claude' | 'codex'; id: string }
export interface ProjectLauncher { id: string; label: string; preset: WorkbenchPreset; command?: string; agentEvents?: boolean }
export interface WorkbenchProject {
  id: string; revision: number; name: string; root: string; path: string; goal: string;
  launchers: ProjectLauncher[]; createdAt: number; updatedAt: number;
  branch?: string; sessions?: string[];
}
export type TaskStatus = 'todo' | 'doing' | 'review' | 'done';
export interface WorkbenchTask {
  id: string; projectId: string; revision: number; title: string; description: string;
  session?: string; status: TaskStatus; createdAt: number; updatedAt: number; hasBaseline: boolean;
}
export interface SavedSession {
  id: string; session: string; root: string; path: string; preset: WorkbenchPreset;
  resume?: ResumeDescriptor; agentEvents?: boolean;
}
export interface SavedLayout {
  mode: 'single' | 'split'; order: string[]; active: string;
  views: Record<string, WorkbenchView>; panes?: string[];
}
export interface SavedWorkspace {
  id: string; revision: number; name: string; projectId?: string; entries: SavedSession[];
  layout: SavedLayout; createdAt: number; updatedAt: number;
}
export interface WorkspaceEntryInspection {
  entryId: string; session: string; status: 'running' | 'resume' | 'fresh' | 'unavailable';
  actualSession?: string; resume?: ResumeDescriptor; detail?: string;
}
export interface WorkspaceInspection { workspaceId: string; revision: number; entries: WorkspaceEntryInspection[] }
export interface WorkspaceRestoreEntry {
  entryId: string; status: 'reused' | 'resumed' | 'created' | 'failed'; session?: string; detail?: string;
}
export interface WorkspaceRestore {
  workspaceId: string; revision: number; entries: WorkspaceRestoreEntry[];
  mapping: Record<string, string>; layout: SavedLayout;
}
export interface ReviewFile {
  path: string; status: 'added' | 'modified' | 'deleted'; previousPath?: string;
  binary?: boolean; limited?: string;
}
export interface ReviewSummary {
  baselineId: string; baseHead?: string; currentHead?: string; branch?: string;
  createdAt: number; files: ReviewFile[]; limited?: string; warnings?: string[];
}
export interface ReviewDiff { file: string; patch: string; binary?: boolean; limited?: string }
export interface ProjectInput {
  id?: string; revision?: number; name: string; root: string; path: string; goal?: string;
  launchers?: ProjectLauncher[];
}
export interface TaskInput {
  id?: string; revision?: number; title: string; description?: string;
  session?: string; status?: TaskStatus;
}
export interface WorkspaceInput {
  id?: string; revision?: number; name: string; projectId?: string;
  entries: { id: string; session: string }[]; layout: SavedLayout;
}
export const AUTOSAVE_LIMIT = 256;
export interface AutosaveSummary {
  id: string; revision: number; updatedAt: number; count: number; overflow: number;
  issues: { session: string; detail: string }[];
}
export interface AutosaveStatus { current?: AutosaveSummary; recovery?: AutosaveSummary; error?: string }
/** Имена живых сессий; только агент сопоставляет им записи, каталоги и беседы. */
export interface AutosaveLayout {
  order: string[]; active?: string; panes?: string[]; views?: Record<string, WorkbenchView>;
}
export type WorkbenchRequest =
  | { action: 'autosave-status' }
  | ({ action: 'autosave-layout' } & AutosaveLayout)
  | { action: 'autosave-inspect'; workspaceId: string; revision: number }
  | { action: 'autosave-dismiss'; workspaceId: string; revision: number }
  | { action: 'autosave-restore'; workspaceId: string; revision: number; allowFresh?: boolean }
  | { action: 'list' }
  | { action: 'project-save'; project: ProjectInput }
  | { action: 'project-delete'; projectId: string; revision: number }
  | { action: 'task-save'; projectId: string; task: TaskInput }
  | { action: 'task-delete' | 'task-start'; projectId: string; taskId: string; revision: number }
  | { action: 'task-review'; projectId: string; taskId: string }
  | { action: 'task-diff'; projectId: string; taskId: string; file: string }
  | { action: 'workspace-save'; workspace: WorkspaceInput }
  | { action: 'workspace-inspect'; workspaceId: string }
  | { action: 'workspace-restore'; workspaceId: string; revision: number; allowFresh?: boolean; agentEvents?: boolean }
  | { action: 'workspace-delete'; workspaceId: string; revision: number }
  | { action: 'run-launch'; projectId: string; launcherId: string; revision: number };
export type WorkbenchFailure = {
  ok: false; reason: 'invalid' | 'not-found' | 'conflict' | 'unavailable' | 'storage' | 'limit' | 'forbidden'; detail: string;
};
export type WorkbenchResult =
  | WorkbenchFailure
  | { ok: true; action: 'autosave-status'; autosave: AutosaveStatus }
  | { ok: true; action: 'autosave-layout' | 'autosave-dismiss' }
  | { ok: true; action: 'autosave-inspect'; inspection: WorkspaceInspection }
  | { ok: true; action: 'autosave-restore'; restore: WorkspaceRestore }
  | { ok: true; action: 'list'; projects: WorkbenchProject[]; tasks: WorkbenchTask[]; workspaces: SavedWorkspace[] }
  | { ok: true; action: 'project-save'; project: WorkbenchProject }
  | { ok: true; action: 'task-save' | 'task-start'; task: WorkbenchTask }
  | { ok: true; action: 'workspace-save'; workspace: SavedWorkspace }
  | { ok: true; action: 'workspace-inspect'; inspection: WorkspaceInspection }
  | { ok: true; action: 'workspace-restore'; restore: WorkspaceRestore }
  | { ok: true; action: 'task-review'; review: ReviewSummary }
  | { ok: true; action: 'task-diff'; diff: ReviewDiff }
  | { ok: true; action: 'run-launch'; session: string }
  | { ok: true; action: 'project-delete' | 'task-delete' | 'workspace-delete' };

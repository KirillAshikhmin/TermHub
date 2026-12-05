// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchProject, WorkbenchRequest, WorkbenchTask } from '@termhub/protocol/workbench';
import { mountProjectReview, reviewEvidence } from '../src/project-review';
import type { FeedEntry, Transport } from '../src/transport';
import { t } from '../src/i18n';
import { createDraftStore } from '../src/draft-store';

const project: WorkbenchProject = { id: 'p', revision: 1, name: 'Project', root: '/projects', path: 'app', goal: '', launchers: [], sessions: ['work'], createdAt: 1, updatedAt: 1 };
const task: WorkbenchTask = { id: 'task', projectId: 'p', revision: 2, title: 'Fix selection', description: '', status: 'review', hasBaseline: true, session: 'work', createdAt: 1, updatedAt: 2 };
const patch = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
let root: HTMLElement;
let transport: Transport;
let acts: Array<{ session: string; action: unknown }>;
beforeEach(() => {
  localStorage.clear(); document.body.replaceChildren(); root = document.createElement('main'); document.body.append(root); acts = [];
  transport = {
    mode: 'lan', storageKey: 'lan:review-test', clientScope: null,
    list: async () => [{ name: 'work', path: '/projects/app', command: 'codex', activityTs: 1, attached: 0, bell: false, title: '' }],
    workbench: async (req: WorkbenchRequest) => req.action === 'task-review'
      ? { ok: true, action: req.action, review: { baselineId: 'base', createdAt: 100, baseHead: 'aaa', currentHead: 'bbb', files: [{ path: 'a.ts', status: 'modified' }, { path: 'image.png', status: 'added', binary: true }], warnings: ['Earlier working changes were kept'] } }
      : { ok: true, action: 'task-diff', diff: { file: req.action === 'task-diff' ? req.file : '', patch: req.action === 'task-diff' && req.file === 'image.png' ? '' : patch, ...(req.action === 'task-diff' && req.file === 'image.png' ? { binary: true } : {}) } },
    feed: async () => ({ ok: true, entries: [], head: '', tail: '', bof: true, eof: true, complete: true, live: false, skipped: 0, agent: 'codex' }),
    act: async (session: string, action: unknown) => { acts.push({ session, action }); return { ok: true }; },
  } as unknown as Transport;
});
const click = (selector: string): void => (root.querySelector(selector) as HTMLButtonElement).click();
const ready = async (): Promise<void> => { await vi.waitFor(() => expect(root.querySelector('[data-review-file="a.ts"]')).not.toBeNull()); };

describe('review задачи', () => {
  it('показывает точный diff и ограничения бинарного файла, без утверждения об успешных проверках', async () => {
    const off = mountProjectReview(root, transport, { project, task, onBack() {} }); await ready();
    expect(root.textContent).toContain('Earlier working changes were kept');
    expect(root.textContent).toContain(t('review.noEvidence'));
    click('[data-review-file="a.ts"]'); await vi.waitFor(() => expect(root.querySelector('[data-review-patch]')?.textContent).toContain('@@ -1 +1 @@'));
    expect(root.querySelector('[data-review-patch]')?.textContent).toContain('+new');
    click('[data-review-file="image.png"]'); await vi.waitFor(() => expect(root.textContent).toContain(t('review.binary')));
    expect(acts).toEqual([]); off();
  });

  it('замечание к hunk попадает в preview с путём/контекстом и отправляется только по кнопке', async () => {
    const off = mountProjectReview(root, transport, { project, task, onBack() {} }); await ready(); click('[data-review-file="a.ts"]');
    await vi.waitFor(() => expect(root.querySelector('[data-review-comment]')).not.toBeNull());
    const hunk = root.querySelector('select[name="context"]') as HTMLSelectElement; hunk.value = '0';
    const comment = root.querySelector('textarea[name="comment"]') as HTMLTextAreaElement; comment.value = 'Please preserve the old selection';
    click('[data-review-comment]'); click('[data-review-preview]');
    const preview = root.querySelector('textarea[name="prompt"]') as HTMLTextAreaElement;
    expect(preview.value).toContain('a.ts'); expect(preview.value).toContain('@@ -1 +1 @@'); expect(preview.value).toContain('Please preserve the old selection');
    expect(acts).toEqual([]); click('[data-review-send]');
    await vi.waitFor(() => expect(acts).toHaveLength(1));
    expect(acts[0]).toEqual({ session: 'work', action: { kind: 'prompt', text: preview.value, key: expect.any(String) } });
    expect(createDraftStore({ origin: location.origin, storageKey: 'lan:review-test', access: 'owner' }, 'work').read().pending).toBeNull(); off();
  });

  it('потерянный ответ остаётся durable pending; дальнейшая проверка доставки доступна в чате', async () => {
    Object.assign(transport, { act: async (session: string, action: unknown) => { acts.push({ session, action }); throw new Error('lost'); } });
    const off = mountProjectReview(root, transport, { project, task, onBack() {} }); await ready(); click('[data-review-file="a.ts"]');
    await vi.waitFor(() => expect(root.querySelector('[data-review-comment]')).not.toBeNull());
    (root.querySelector('textarea[name="comment"]') as HTMLTextAreaElement).value = 'Fix'; click('[data-review-comment]'); click('[data-review-preview]'); click('[data-review-send]');
    await vi.waitFor(() => expect(root.textContent).toContain(t('review.uncertain')));
    const pending = createDraftStore({ origin: location.origin, storageKey: 'lan:review-test', access: 'owner' }, 'work').read().pending;
    expect(pending?.text).toContain('Fix'); expect(acts).toHaveLength(1);
    expect((root.querySelector('[data-review-send]') as HTMLButtonElement).disabled).toBe(true);
    click('[data-review-send]'); await Promise.resolve(); expect(acts).toHaveLength(1);
    expect(root.querySelector('a')?.getAttribute('href')).toBe('#/sfeed/work');
    off();
  });

  it('revoked scope после review блокирует отправку, даже когда кнопка ещё видна', async () => {
    const off = mountProjectReview(root, transport, { project, task, onBack() {} }); await ready(); click('[data-review-file="a.ts"]');
    await vi.waitFor(() => expect(root.querySelector('[data-review-comment]')).not.toBeNull());
    (root.querySelector('textarea[name="comment"]') as HTMLTextAreaElement).value = 'Fix'; click('[data-review-comment]'); click('[data-review-preview]');
    Object.assign(transport, { clientScope: { session: 'work', write: true, files: false } }); click('[data-review-send]');
    await vi.waitFor(() => expect(root.textContent).toContain(t('workbench.forbidden'))); expect(acts).toEqual([]); off();
  });

  it('подтверждённый поздний ответ очищает pending, не меняя следующий экран', async () => {
    let accept!: (value: { ok: true }) => void;
    Object.assign(transport, { act: async (session: string, action: unknown) => { acts.push({ session, action }); return new Promise((resolve) => { accept = resolve; }); } });
    const off = mountProjectReview(root, transport, { project, task, onBack() {} }); await ready(); click('[data-review-file="a.ts"]');
    await vi.waitFor(() => expect(root.querySelector('[data-review-comment]')).not.toBeNull());
    (root.querySelector('textarea[name="comment"]') as HTMLTextAreaElement).value = 'Fix'; click('[data-review-comment]'); click('[data-review-preview]'); click('[data-review-send]');
    await vi.waitFor(() => expect(acts).toHaveLength(1)); off(); root.textContent = 'next screen'; accept({ ok: true });
    const draft = createDraftStore({ origin: location.origin, storageKey: 'lan:review-test', access: 'owner' }, 'work');
    await vi.waitFor(() => expect(draft.read().pending).toBeNull()); expect(root.textContent).toBe('next screen');
  });
});

describe('сведения о проверках', () => {
  it('учитывает только команды из назначенной ленты после baseline и отделяет unknown от done', () => {
    const entries: FeedEntry[] = [
      { id: 'old', at: 50, kind: 'tool', tool: 'Bash', text: 'npm test', result: { state: 'done' } },
      { id: 'said', at: 101, kind: 'agent', text: 'npm test passed' },
      { id: 'check', at: 102, kind: 'tool', tool: 'Bash', text: 'npm test', result: { state: 'done' } },
      { id: 'unknown', at: 103, kind: 'tool', tool: 'exec_command', text: 'npx tsc --noEmit' },
      { id: 'failed', at: 104, kind: 'tool', tool: 'Bash', text: 'pytest tests', result: { state: 'failed', exit: 1 } },
    ];
    expect(reviewEvidence(entries, 100)).toEqual([
      { id: 'check', at: 102, text: 'npm test', state: 'finished' },
      { id: 'unknown', at: 103, text: 'npx tsc --noEmit', state: 'unknown' },
      { id: 'failed', at: 104, text: 'pytest tests', state: 'failed', exit: 1 },
    ]);
  });
});

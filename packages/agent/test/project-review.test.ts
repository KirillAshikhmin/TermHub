import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectReviewService } from '../src/project-review.js';
import type { WorkbenchProject } from '@termhub/protocol/workbench';

const exec = promisify(execFile);
let root: string, repo: string, data: string, project: WorkbenchProject, review: ProjectReviewService;
const git = async (...args: string[]) => (await exec('git', args, { cwd: repo, env: {
  ...process.env, GIT_AUTHOR_NAME: 'Review Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Review Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
} })).stdout;
const write = (name: string, text: string | Buffer) => fsp.writeFile(path.join(repo, name), text);
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'termhub-review-')));
  repo = path.join(root, 'project'); data = path.join(root, 'state'); await fsp.mkdir(repo);
  await git('init', '-q', '-b', 'main'); await write('a.txt', 'base\n'); await write('old.txt', 'old\n');
  await git('add', '.'); await git('commit', '-qm', 'base');
  project = { id: 'project-a', revision: 1, name: 'Project', root, path: 'project', goal: '', launchers: [], createdAt: 1, updatedAt: 1 };
  review = new ProjectReviewService({ roots: [root], dataDir: data });
});
afterEach(async () => { await fsp.rm(root, { recursive: true, force: true }); });

describe('review относительно начала задачи', () => {
  it('отделяет предсуществующий dirty текст и новые файлы от работы задачи', async () => {
    await write('a.txt', 'base\nexisting draft\n'); await write('before.txt', 'already here\n');
    const id = await review.capture(project);
    await write('a.txt', 'base\nexisting draft\nagent change\n'); await write('new.txt', 'new result\n');
    const result = await review.files(id, project);
    expect(result.files.map(f => [f.path, f.status])).toEqual([['a.txt', 'modified'], ['new.txt', 'added']]);
    const patch = (await review.diff(id, project, 'a.txt')).patch;
    expect(patch).toContain('+agent change'); expect(patch).not.toContain('+existing draft');
    expect((await review.diff(id, project, 'before.txt')).patch).toBe('');
  });
  it('видит закоммиченный после старта результат и удаления', async () => {
    const id = await review.capture(project);
    await write('committed.txt', 'committed\n'); await fsp.unlink(path.join(repo, 'old.txt'));
    await git('add', '-A'); await git('commit', '-qm', 'task');
    expect((await review.files(id, project)).files.map(f => [f.path, f.status])).toEqual([['committed.txt', 'added'], ['old.txt', 'deleted']]);
    expect((await review.diff(id, project, 'old.txt')).patch).toContain('-old');
  });
  it('переживает перезапуск сервиса и не меняет worktree/index', async () => {
    await write('a.txt', 'dirty\n'); await git('add', 'a.txt');
    const before = await git('status', '--porcelain'); const staged = await git('diff', '--cached');
    const id = await review.capture(project);
    const again = new ProjectReviewService({ roots: [root], dataDir: data });
    expect((await again.files(id, project)).files).toEqual([]);
    expect(await git('status', '--porcelain')).toBe(before); expect(await git('diff', '--cached')).toBe(staged);
    expect((await fsp.stat(path.join(data, 'review', id + '.json'))).mode & 0o777).toBe(0o600);
  });
  it('не читает другую задачу/проект, абсолютный путь, traversal и symlink', async () => {
    const id = await review.capture(project);
    await expect(review.files(id, { ...project, id: 'other' })).rejects.toThrow();
    for (const file of ['../secret', '/etc/passwd', '.git/config', 'dir/../../secret']) {
      await expect(review.diff(id, project, file)).rejects.toThrow();
    }
    await fsp.symlink('/etc/passwd', path.join(repo, 'link'));
    const diff = await review.diff(id, project, 'link');
    expect(diff.limited).toBeTruthy(); expect(diff.patch).toBe('');
  });
  it('показывает ограничения для бинарных/больших файлов', async () => {
    const id = await review.capture(project);
    await write('blob.bin', Buffer.from([0, 1, 2])); await write('huge.txt', 'x'.repeat(600 * 1024));
    const files = (await review.files(id, project)).files;
    expect(files.find(f => f.path === 'blob.bin')?.binary).toBe(true);
    expect(files.find(f => f.path === 'huge.txt')?.limited).toBeTruthy();
    expect((await review.diff(id, project, 'blob.bin')).patch).toBe('');
  });
  it('не приписывает задаче прежние большие файлы и ссылки, если они не менялись', async () => {
    await write('large-existing.txt', 'a'.repeat(600 * 1024));
    await fsp.symlink('a.txt', path.join(repo, 'existing-link'));
    const id = await review.capture(project);
    expect((await review.files(id, project)).files).toEqual([]);
    await write('large-existing.txt', 'b'.repeat(600 * 1024));
    expect((await review.files(id, project)).files).toEqual([{ path: 'large-existing.txt', status: 'modified', limited: 'File exceeds 512 KiB' }]);
  });
  it('добавление и удаление пустого файла имеют diff с заголовком и режимом', async () => {
    await write('empty-old.txt', ''); await git('add', '.'); await git('commit', '-qm', 'empty file');
    const id = await review.capture(project);
    await write('empty new.txt', ''); await fsp.unlink(path.join(repo, 'empty-old.txt'));
    const added = (await review.diff(id, project, 'empty new.txt')).patch;
    const deleted = (await review.diff(id, project, 'empty-old.txt')).patch;
    expect(added).toContain('new file mode 100644');
    expect(added).toContain('diff --git "a/empty new.txt" "b/empty new.txt"');
    expect(deleted).toContain('deleted file mode 100644');
    expect(deleted).toContain('diff --git "a/empty-old.txt" "b/empty-old.txt"');
  });
  it('повреждённый HEAD не объявляется репозиторием до первого коммита', async () => {
    const tree = (await git('rev-parse', 'HEAD^{tree}')).trim();
    for (const invalid of ['not-a-commit', tree]) {
      await fsp.writeFile(path.join(repo, '.git', 'refs', 'heads', 'main'), invalid + '\n');
      await expect(review.capture(project)).rejects.toThrow();
    }
  });
  it('ограничивает review каталогом проекта внутри монорепозитория', async () => {
    await fsp.mkdir(path.join(repo, 'sub')); await write('sub/inside.txt', 'base\n');
    await git('add', '.'); await git('commit', '-qm', 'sub');
    project = { ...project, path: 'project/sub' };
    const id = await review.capture(project); await write('a.txt', 'outside\n'); await write('sub/inside.txt', 'changed\n');
    expect((await review.files(id, project)).files.map(f => f.path)).toEqual(['inside.txt']);
    expect((await review.diff(id, project, 'inside.txt')).patch).toContain('+changed');
  });
  it('поддерживает репозиторий до первого коммита и необычные имена файлов', async () => {
    await fsp.rm(path.join(repo, '.git'), { recursive: true }); await git('init', '-q', '-b', 'main');
    const id = await review.capture(project);
    await write('name with spaces.txt', 'added\n');
    expect((await review.files(id, project)).files.map(f => f.path)).toEqual(['name with spaces.txt']);
  });
});

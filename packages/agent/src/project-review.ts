// Снимок начала задачи: HEAD плюс содержимое уже изменённых файлов. Индекс и
// рабочее дерево не трогаем; после новых коммитов сравниваем с тем же началом.
import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import type { ReviewDiff, ReviewFile, ReviewSummary, WorkbenchProject } from '@termhub/protocol/workbench';

const exec = promisify(execFile);
const FILE_LIMIT = 512 * 1024;
const SNAPSHOT_LIMIT = 8 * 1024 * 1024;
const FILES_LIMIT = 2000;
const GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never',
  '-c', 'core.pager=cat', '-c', 'core.editor=true', '-c', 'status.renames=false'];
interface Content { exists: boolean; data?: string; mode?: string; binary?: boolean; limited?: string; fingerprint?: string }
interface Context { top: string; dir: string; prefix: string }
interface Baseline {
  version: 1; id: string; projectId: string; root: string; projectPath: string;
  top: string; dir: string; head?: string; createdAt: number; overrides: Record<string, Content>;
}
const inside = (root: string, file: string): boolean => file === root || file.startsWith(root + path.sep);
function checkFile(file: string): void {
  if (!file || file.length > 4096 || path.isAbsolute(file) || file.includes('\0')
    || file.split('/').some(p => p === '..' || p === '.git')) throw new Error('Invalid review file');
}
async function git(cwd: string, args: string[], allowDiff = false): Promise<string> {
  try {
    return (await exec('git', [...GIT, ...args], { cwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0' },
    })).stdout;
  } catch (error) {
    const e = error as { code?: number; stdout?: string };
    if (allowDiff && e.code === 1 && typeof e.stdout === 'string') return e.stdout;
    throw error;
  }
}
async function head(top: string): Promise<string | undefined> {
  try {
    const value = (await git(top, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (!/^[a-f0-9]{40,64}$/.test(value)) throw new Error('Invalid Git HEAD');
    return value;
  } catch (error) {
    // Unborn HEAD — символическая ссылка на ещё не существующую ветку. Повреждённый
    // ref или исчезнувший объект не означают «снимок начинается с пустого дерева».
    const ref = (await git(top, ['symbolic-ref', '--quiet', 'HEAD'])).trim();
    if (!ref.startsWith('refs/heads/')) throw error;
    try { await git(top, ['show-ref', '--verify', '--quiet', ref]); }
    catch (missing) { if ((missing as { code?: number }).code === 1) return undefined; throw missing; }
    throw error;
  }
}
function content(data: Buffer, mode: string): Content {
  return { exists: true, mode, ...(data.includes(0) ? { binary: true } : {}), data: data.toString('base64') };
}
function same(a: Content, b: Content): boolean {
  if (a.limited || b.limited) return a.exists === b.exists && a.mode === b.mode && a.limited === b.limited &&
    a.fingerprint !== undefined && a.fingerprint === b.fingerprint;
  return a.exists === b.exists && a.data === b.data && a.mode === b.mode;
}
/** Для объекта, чьи байты не читаем, неизменный inode/size/mtime/ctime доказывает,
 *  что после baseline его не трогали. При изменении метаданных сравнение остаётся
 *  ограниченным; равенства содержимого по одному размеру мы не обещаем. */
function fingerprint(stat: Stats): string {
  return createHash('sha256').update(JSON.stringify([stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs])).digest('hex');
}
function change(file: string, before: Content, after: Content): ReviewFile {
  return { path: file, status: !before.exists ? 'added' : !after.exists ? 'deleted' : 'modified',
    ...(before.binary || after.binary ? { binary: true } : {}),
    ...(before.limited || after.limited ? { limited: before.limited ?? after.limited } : {}),
  };
}

export class ProjectReviewService {
  private readonly dir: string;
  constructor(private readonly opts: { roots: string[]; dataDir: string }) { this.dir = path.join(opts.dataDir, 'review'); }

  private async context(project: WorkbenchProject): Promise<Context> {
    if (!this.opts.roots.includes(project.root) || path.isAbsolute(project.path) || project.path.split('/').includes('..')) {
      throw new Error('Unknown project root');
    }
    const root = await fsp.realpath(project.root);
    const dir = await fsp.realpath(path.resolve(root, project.path));
    if (!inside(root, dir) || !(await fsp.stat(dir)).isDirectory()) throw new Error('Project outside root');
    let candidate = dir;
    for (;;) {
      if (await fsp.lstat(path.join(candidate, '.git')).then(() => true, () => false)) break;
      if (candidate === root) throw new Error('Task review requires a Git repository');
      candidate = path.dirname(candidate);
      if (!inside(root, candidate)) throw new Error('Task review requires a Git repository');
    }
    const top = await fsp.realpath((await git(dir, ['rev-parse', '--show-toplevel'])).trim());
    if (!inside(root, top) || !inside(top, dir)) throw new Error('Repository outside root');
    return { top, dir, prefix: path.relative(top, dir).split(path.sep).join('/') };
  }

  private async working(ctx: Context, file: string): Promise<Content> {
    checkFile(file);
    const absolute = path.resolve(ctx.dir, file);
    if (!inside(ctx.dir, absolute)) throw new Error('File outside project');
    let stat;
    try { stat = await fsp.lstat(absolute); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false }; throw error; }
    if (stat.isSymbolicLink()) return { exists: true, limited: 'Symbolic links are not read', fingerprint: fingerprint(stat) };
    const real = await fsp.realpath(absolute);
    if (!inside(ctx.dir, real)) throw new Error('File outside project');
    if (!stat.isFile()) return { exists: true, limited: 'Not a regular file', fingerprint: fingerprint(stat) };
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    if (stat.size > FILE_LIMIT) return { exists: true, mode, limited: 'File exceeds 512 KiB', fingerprint: fingerprint(stat) };
    const handle = await fsp.open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > FILE_LIMIT) return { exists: true, mode, limited: 'File exceeds 512 KiB', fingerprint: fingerprint(before) };
      const bytes = Buffer.alloc(FILE_LIMIT + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytesRead > FILE_LIMIT) {
        throw new Error('File changed while taking snapshot; retry');
      }
      return content(bytes.subarray(0, bytesRead), mode);
    } finally { await handle.close(); }
  }

  private async committed(ctx: Context, rev: string | undefined, file: string): Promise<Content> {
    checkFile(file);
    if (!rev) return { exists: false };
    const rel = ctx.prefix ? `${ctx.prefix}/${file}` : file;
    const tree = await git(ctx.top, ['ls-tree', '-z', rev, '--', rel]);
    if (!tree) return { exists: false };
    const match = /^(\d+) (blob|commit) ([0-9a-f]+)\t/.exec(tree);
    if (!match) throw new Error('Invalid Git tree entry');
    const mode = match[1]!;
    if (mode === '120000' || match[2] === 'commit') return { exists: true, mode, limited: 'Links and submodules are not read' };
    const size = Number((await git(ctx.top, ['cat-file', '-s', match[3]!])).trim());
    if (!Number.isFinite(size) || size > FILE_LIMIT) return { exists: true, mode, limited: 'File exceeds 512 KiB' };
    const { stdout } = await exec('git', [...GIT, 'cat-file', 'blob', match[3]!], {
      cwd: ctx.top, encoding: 'buffer', maxBuffer: FILE_LIMIT + 1, timeout: 15000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return content(stdout, mode);
  }

  private async changed(ctx: Context, rev?: string): Promise<string[]> {
    const tracked = rev
      ? await git(ctx.top, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', rev, '--'])
      : await git(ctx.top, ['ls-files', '-z', '--cached']);
    const untracked = await git(ctx.top, ['ls-files', '-z', '--others', '--exclude-standard']);
    const prefix = ctx.prefix ? ctx.prefix + '/' : '';
    const files = [...new Set((tracked + untracked).split('\0').filter(Boolean)
      .filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length)))].sort();
    if (files.length > FILES_LIMIT) throw new Error('Review exceeds 2000 changed files');
    for (const file of files) checkFile(file);
    return files;
  }

  async capture(project: WorkbenchProject): Promise<string> {
    const ctx = await this.context(project);
    const baseHead = await head(ctx.top);
    const overrides: Record<string, Content> = Object.create(null) as Record<string, Content>;
    let bytes = 0;
    for (const file of await this.changed(ctx, baseHead)) {
      const value = await this.working(ctx, file);
      bytes += value.data?.length ?? 0;
      if (bytes > SNAPSHOT_LIMIT) throw new Error('Existing changes exceed the 8 MiB snapshot limit');
      overrides[file] = value;
    }
    if (await head(ctx.top) !== baseHead) throw new Error('Git HEAD changed while taking snapshot; retry');
    const id = randomUUID();
    const snapshot: Baseline = { version: 1, id, projectId: project.id, root: project.root, projectPath: project.path,
      top: ctx.top, dir: ctx.dir, head: baseHead, createdAt: Date.now(), overrides };
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 }); await fsp.chmod(this.dir, 0o700);
    const tmp = path.join(this.dir, id + '.tmp');
    try {
      await fsp.writeFile(tmp, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
      await fsp.rename(tmp, path.join(this.dir, id + '.json'));
    } finally { await fsp.rm(tmp, { force: true }); }
    return id;
  }

  private async load(id: string, project: WorkbenchProject): Promise<{ saved: Baseline; ctx: Context }> {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid review snapshot');
    const file = path.join(this.dir, id + '.json');
    if ((await fsp.stat(file)).size > SNAPSHOT_LIMIT + 1024 * 1024) throw new Error('Invalid review snapshot size');
    const saved = JSON.parse(await fsp.readFile(file, 'utf8')) as Baseline;
    if (saved.version !== 1 || saved.id !== id || saved.projectId !== project.id || saved.root !== project.root
      || saved.projectPath !== project.path || !saved.overrides || (saved.head && !/^[0-9a-f]{40,64}$/.test(saved.head))) {
      throw new Error('Snapshot does not belong to this project');
    }
    const ctx = await this.context(project);
    if (ctx.dir !== saved.dir || ctx.top !== saved.top) throw new Error('Project location changed since task start');
    return { saved, ctx };
  }
  private before(saved: Baseline, ctx: Context, file: string): Promise<Content> {
    return Object.hasOwn(saved.overrides, file) ? Promise.resolve(saved.overrides[file]!) : this.committed(ctx, saved.head, file);
  }

  async files(id: string, project: WorkbenchProject): Promise<ReviewSummary> {
    const { saved, ctx } = await this.load(id, project);
    const candidates = [...new Set([...Object.keys(saved.overrides), ...await this.changed(ctx, saved.head)])].sort();
    if (candidates.length > FILES_LIMIT) throw new Error('Review exceeds 2000 changed files');
    const files: ReviewFile[] = [];
    for (const file of candidates) {
      const before = await this.before(saved, ctx, file); const after = await this.working(ctx, file);
      if (!same(before, after)) files.push(change(file, before, after));
    }
    const currentHead = await head(ctx.top);
    const branch = (await git(ctx.top, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
    return { baselineId: id, baseHead: saved.head, currentHead, createdAt: saved.createdAt, files,
      ...(branch ? { branch } : {}), ...(files.some(file => file.limited) ? { warnings: ['Some files cannot be compared; see file limitations'] } : {}) };
  }

  async diff(id: string, project: WorkbenchProject, file: string): Promise<ReviewDiff> {
    checkFile(file);
    const { saved, ctx } = await this.load(id, project);
    const before = await this.before(saved, ctx, file); const after = await this.working(ctx, file);
    const state = change(file, before, after);
    if (same(before, after)) return { file, patch: '' };
    if (state.binary || state.limited) return { file, patch: '', binary: state.binary, limited: state.limited };
    const temporary = await fsp.mkdtemp(path.join(this.dir, '.diff-'));
    try {
      await fsp.writeFile(path.join(temporary, 'before'), Buffer.from(before.data ?? '', 'base64'), { mode: 0o600 });
      await fsp.writeFile(path.join(temporary, 'after'), Buffer.from(after.data ?? '', 'base64'), { mode: 0o600 });
      let patch = await git(temporary, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-renames', '--', 'before', 'after'], true);
      const from = JSON.stringify(`a/${file}`), to = JSON.stringify(`b/${file}`);
      const header = `diff --git ${from} ${to}`;
      patch = patch.replace(/^diff --git .*$/m, header)
        .replace(/^--- .*$/m, before.exists ? `--- ${from}` : '--- /dev/null')
        .replace(/^\+\+\+ .*$/m, after.exists ? `+++ ${to}` : '+++ /dev/null');
      const mode = !before.exists ? `new file mode ${after.mode ?? '100644'}` : !after.exists ? `deleted file mode ${before.mode ?? '100644'}` :
        before.mode && after.mode && before.mode !== after.mode ? `old mode ${before.mode}\nnew mode ${after.mode}` : '';
      if (mode) {
        if (!patch) patch = `${header}\n`;
        patch = patch.replace(header, `${header}\n${mode}`);
        // Временный пустой файл не является Git-объектом отсутствующей стороны.
        if (before.exists !== after.exists) patch = patch.replace(/^index .*\n/m, '');
      }
      if (patch.length > FILE_LIMIT) return { file, patch: patch.slice(0, FILE_LIMIT), limited: 'Diff exceeds 512 KiB; showing its beginning' };
      return { file, patch };
    } finally { await fsp.rm(temporary, { recursive: true, force: true }); }
  }
}

import './workbench.css';

import type { ReviewDiff, ReviewSummary, WorkbenchProject, WorkbenchTask } from '@termhub/protocol/workbench';
import type { FeedEntry, Transport } from './transport';
import { createDraftStore, type PendingAttempt } from './draft-store';
import { getLang, t } from './i18n';
import { sfeedHash } from './routes';

interface ReviewOptions { project: WorkbenchProject; task: WorkbenchTask; onBack(): void }
interface Comment { id: number; file: string; context: string; text: string }
export interface ReviewEvidence { id: string; at: number; text: string; state: 'finished' | 'failed' | 'running' | 'stopped' | 'unknown'; exit?: number }
const CHECK_COMMAND = /\b(?:npm\s+(?:test|run\s+(?:test|check|lint|build|typecheck))|pnpm\s+(?:test|check|lint|build|typecheck)|yarn\s+(?:test|check|lint|build|typecheck)|vitest|jest|pytest|unittest|tsc\b|cargo\s+(?:test|check|clippy)|go\s+test|gradlew?\b[^\n]*(?:test|check)|mvn\s+(?:test|verify)|swift\s+test|xcodebuild\b[^\n]*test)\b/i;
const SHELL_TOOL = /^(?:bash|shell|exec_command|execute|run_command|command|terminal)$/i;

/** Это свидетельства из загруженного окна назначенной сессии, а не аттестация задачи. */
export function reviewEvidence(entries: readonly FeedEntry[], since: number): ReviewEvidence[] {
  return entries.filter((entry) => entry.kind === 'tool' && entry.at >= since && SHELL_TOOL.test(entry.tool ?? '') && CHECK_COMMAND.test(entry.text)).map((entry) => ({
    id: entry.id, at: entry.at, text: entry.text, state: entry.result?.state === 'done' ? 'finished' : entry.result?.state ?? 'unknown', ...(entry.result?.exit === undefined ? {} : { exit: entry.result.exit }),
  }));
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] => { const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const button = (label: string, run: () => void): HTMLButtonElement => { const node = el('button', 'th-workbench__button', label); node.type = 'button'; node.addEventListener('click', run); return node; };
const fieldLabel = (key: string, field: HTMLElement): HTMLLabelElement => { const label = el('label', 'th-workbench__field'); label.append(el('span', '', t(key)), field); return label; };
const attemptKey = (): string => { try { return crypto.randomUUID(); } catch { return `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`; } };

function hunks(patch: string): string[] {
  const out: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) out.push(line);
    else if (out.length) out[out.length - 1] += '\n' + line;
  }
  return out;
}

export function mountProjectReview(root: HTMLElement, transport: Transport, options: ReviewOptions): () => void {
  const { project, task } = options;
  let disposed = false, generation = 0, diffGeneration = 0, serial = 0, sending = false, sent = false;
  let summary: ReviewSummary | null = null;
  let pending: { session: string; attempt: PendingAttempt } | null = null;
  let knownHumanIds: string[] = [];
  const comments: Comment[] = [];
  const shell = el('section', 'th-review');
  const toolbar = el('div', 'th-workbench__sectionhead'); toolbar.append(button(t('workbench.back'), options.onBack), el('h1', '', t('review.title', { task: task.title })));
  const status = el('p', 'th-workbench__status'); status.setAttribute('role', 'status');
  const error = el('p', 'th-workbench__error'); error.setAttribute('role', 'alert');
  const metadata = el('div', 'th-review__meta');
  const files = el('div', 'th-review__files');
  const diff = el('section', 'th-review__diff');
  const grid = el('div', 'th-review__grid'); grid.append(files, diff);
  const evidence = el('section', 'th-workbench__section');
  const commentList = el('div', 'th-review__comments');
  const packet = el('section', 'th-workbench__section'); packet.append(el('h2', '', t('review.comments')), commentList);
  const preview = el('textarea', 'th-review__prompt'); preview.name = 'prompt'; preview.rows = 12; preview.hidden = true;
  const target = el('select'); target.name = 'target';
  const targetLabel = fieldLabel('review.target', target); targetLabel.hidden = true;
  const send = button(t('review.send'), () => void sendPacket()); send.dataset.reviewSend = ''; send.hidden = true;
  const openChat = el('a', 'th-workbench__button', t('review.openChat')); openChat.hidden = true;
  const makePreview = button(t('review.preview'), () => {
    if (sending || pending || sent) return;
    preview.value = [t('review.promptIntro', { task: task.title, project: project.name }), ...comments.map((item, index) => `${index + 1}. ${item.file}\n${item.text}\n\n${t('review.context')}:\n${item.context}`)].join('\n\n');
    preview.hidden = false; targetLabel.hidden = false; send.hidden = false; syncSend();
  }); makePreview.dataset.reviewPreview = ''; makePreview.disabled = true;
  packet.append(makePreview, fieldLabel('review.prompt', preview), targetLabel, send, openChat);
  shell.append(toolbar, status, error, metadata, grid, evidence, packet); root.replaceChildren(shell);
  const guard = (): void => {
    if (disposed) throw new Error('unavailable');
    if (transport.clientScope) throw new Error('forbidden');
    if (navigator.onLine === false || transport.isStreaming === false) throw new Error('offline');
  };
  const showError = (err: unknown): void => {
    if (disposed) return;
    const key = err instanceof Error && ['forbidden', 'offline', 'conflict'].includes(err.message) ? `workbench.${err.message}` : 'review.error';
    error.textContent = t(key);
  };
  function syncSend(): void {
    makePreview.disabled = !comments.length || sending || !!pending || sent;
    send.disabled = sending || !!pending || sent || !preview.value.trim() || !target.value || navigator.onLine === false || transport.isStreaming === false;
    preview.readOnly = !!pending || sending || sent; target.disabled = !!pending || sending || sent;
  }
  const networkChanged = (): void => syncSend(); window.addEventListener('online', networkChanged); window.addEventListener('offline', networkChanged);
  preview.addEventListener('input', syncSend); target.addEventListener('change', syncSend);
  const invalidatePreview = (): void => { if (!pending && !sent) { preview.hidden = true; preview.value = ''; send.hidden = true; targetLabel.hidden = true; } syncSend(); };
  const paintComments = (): void => {
    commentList.replaceChildren();
    for (const item of comments) {
      const row = el('article', 'th-workbench__card'); row.append(el('strong', '', item.file), el('p', 'th-workbench__description', item.text), el('pre', 'th-review__context', item.context));
      const remove = button(t('workbench.delete'), () => { if (pending || sending || sent) return; comments.splice(comments.indexOf(item), 1); paintComments(); invalidatePreview(); }); row.append(remove); commentList.append(row);
    }
    syncSend();
  };

  async function sendPacket(): Promise<void> {
    if (sending || sent || pending) return;
    try { guard(); } catch (err) { showError(err); return; }
    if (!target.value || !preview.value.trim()) return;
    const request = pending ?? { session: target.value, attempt: { key: attemptKey(), text: preview.value, at: Date.now(), knownHumanIds, state: 'sending' as const, over: false } };
    if (new TextEncoder().encode(JSON.stringify({ session: request.session, action: { kind: 'prompt', text: request.attempt.text, key: request.attempt.key } })).length > 60 * 1024) { error.textContent = t('review.tooLong'); return; }
    const drafts = createDraftStore({ origin: location.origin, storageKey: transport.storageKey ?? `lan:${location.origin}`, access: 'owner' }, request.session);
    if (!drafts.beginAttempt(request.attempt)) { error.textContent = t('review.pendingOrStorage'); openChat.href = sfeedHash(request.session); openChat.hidden = false; return; }
    pending = request; sending = true; error.textContent = ''; syncSend();
    try {
      guard();
      const result = await transport.act(request.session, { kind: 'prompt', text: request.attempt.text, key: request.attempt.key });
      // Известный ответ завершает попытку и после ухода с экрана. Старый scoped
      // handle сам откажет, если права/источник уже отозваны.
      drafts.clearAttempt(request.attempt.key);
      if (disposed) return;
      guard();
      if (result.ok) {
        pending = null; sent = true; status.textContent = t('review.sent'); openChat.href = sfeedHash(request.session); openChat.hidden = false;
      } else {
        pending = null; error.textContent = t('review.sendFailed', { reason: result.reason });
      }
    } catch {
      if (!disposed) { error.textContent = t('review.uncertain'); openChat.href = sfeedHash(request.session); openChat.hidden = false; }
    } finally { sending = false; if (!disposed) syncSend(); }
  }

  function paintDiff(value: ReviewDiff): void {
    diff.replaceChildren(); diff.append(el('h2', '', value.file));
    if (value.binary) diff.append(el('p', 'th-workbench__hint', t('review.binary')));
    if (value.limited) diff.append(el('p', 'th-workbench__hint', t('review.limited', { detail: value.limited })));
    const code = el('pre', 'th-review__patch', value.patch); code.dataset.reviewPatch = ''; diff.append(code);
    if (!value.patch && !value.binary && !value.limited) diff.append(el('p', 'th-workbench__hint', t('review.emptyDiff')));
    const parts = hunks(value.patch);
    const context = el('select'); context.name = 'context';
    const all = el('option', '', t('review.wholeFile')); all.value = 'file'; context.append(all);
    parts.forEach((part, index) => { const option = el('option', '', part.split('\n')[0]!); option.value = String(index); context.append(option); });
    const comment = el('textarea'); comment.name = 'comment'; comment.rows = 3; comment.maxLength = 4000;
    const add = button(t('review.addComment'), () => {
      if (!comment.value.trim() || pending || sending || sent) return;
      if (comments.length >= 30) { error.textContent = t('review.tooLong'); return; }
      const raw = context.value === 'file' ? value.patch : parts[Number(context.value)] ?? '';
      const snippet = raw.length > 6000 ? raw.slice(0, 6000) + '\n' + t('review.contextLimited') : raw;
      comments.push({ id: ++serial, file: value.file, context: snippet || t(value.binary ? 'review.binary' : 'review.emptyDiff'), text: comment.value.trim() });
      comment.value = ''; paintComments(); invalidatePreview();
    }); add.dataset.reviewComment = ''; diff.append(fieldLabel('review.context', context), fieldLabel('review.comment', comment), add);
  }

  async function openFile(file: string): Promise<void> {
    const current = ++diffGeneration;
    diff.replaceChildren(el('p', '', t('workbench.loading'))); error.textContent = '';
    try {
      guard(); const result = await transport.workbench({ action: 'task-diff', projectId: project.id, taskId: task.id, file }); guard();
      if (disposed || current !== diffGeneration) return;
      if (!result.ok) throw new Error(result.reason);
      if (result.action !== 'task-diff' || result.diff.file !== file) throw new Error('invalid'); paintDiff(result.diff);
    } catch (err) { if (current === diffGeneration) showError(err); }
  }

  async function readEvidence(since: number, current: number): Promise<void> {
    evidence.replaceChildren(el('h2', '', t('review.checks')), el('p', 'th-workbench__hint', t('review.evidenceHint')));
    if (!task.session) { evidence.append(el('p', '', t('review.noEvidence'))); return; }
    try {
      guard(); const page = await transport.feed(task.session, { limit: 200 }); guard();
      if (disposed || current !== generation) return;
      if (!page.ok) throw new Error('feed');
      knownHumanIds = page.entries.filter((entry) => entry.kind === 'human').map((entry) => entry.id);
      const checks = reviewEvidence(page.entries, since);
      if (!checks.length) evidence.append(el('p', '', t('review.noEvidence')));
      for (const item of checks) {
        const row = el('article', 'th-workbench__card'); row.dataset.evidenceState = item.state;
        row.append(el('pre', 'th-workbench__command', item.text), el('p', '', t(`review.evidence.${item.state}`)), el('time', '', new Date(item.at).toLocaleString(getLang())));
        if (item.exit !== undefined) row.append(el('p', '', t('review.exit', { code: item.exit }))); evidence.append(row);
      }
      if (!page.bof || !page.complete || page.skipped) evidence.append(el('p', 'th-workbench__hint', t('review.evidencePartial')));
    } catch { if (!disposed && current === generation) evidence.append(el('p', 'th-workbench__hint', t('review.evidenceUnavailable'))); }
  }

  async function load(): Promise<void> {
    const current = ++generation; status.textContent = t('workbench.loading');
    if (!task.hasBaseline) { status.textContent = t('review.noBaseline'); return; }
    try {
      const sessions = await transport.list(); guard();
      const result = await transport.workbench({ action: 'task-review', projectId: project.id, taskId: task.id }); guard();
      if (disposed || current !== generation) return;
      if (!result.ok) throw new Error(result.reason);
      if (result.action !== 'task-review') throw new Error('invalid');
      summary = result.review; status.textContent = '';
      metadata.replaceChildren(el('p', '', t('review.baseline', { time: new Date(summary.createdAt).toLocaleString(getLang()) })), el('p', 'th-workbench__hint', t('review.baselineHint')));
      if (summary.baseHead || summary.currentHead) metadata.append(el('code', '', `${summary.baseHead?.slice(0, 12) ?? '—'} → ${summary.currentHead?.slice(0, 12) ?? '—'}`));
      if (summary.limited) metadata.append(el('p', 'th-workbench__hint', t('review.limited', { detail: summary.limited })));
      for (const warning of summary.warnings ?? []) metadata.append(el('p', 'th-workbench__hint', warning));
      files.replaceChildren(el('h2', '', t('review.files')));
      for (const file of summary.files) {
        const open = button(`${t(`review.fileStatus.${file.status}`)} · ${file.path}`, () => void openFile(file.path)); open.dataset.reviewFile = file.path; files.append(open);
        if (file.limited) files.append(el('p', 'th-workbench__hint', t('review.limited', { detail: file.limited })));
      }
      if (!summary.files.length) files.append(el('p', '', t('review.noChanges')));
      target.replaceChildren();
      for (const session of sessions.filter((session) => project.sessions?.includes(session.name))) { const option = el('option', '', session.name); option.value = session.name; target.append(option); }
      if (task.session && [...target.options].some((option) => option.value === task.session)) target.value = task.session;
      syncSend(); void readEvidence(summary.createdAt, current);
    } catch (err) { if (!disposed && current === generation) { status.textContent = ''; showError(err); } }
  }
  void load();
  return () => { disposed = true; generation++; diffGeneration++; window.removeEventListener('online', networkChanged); window.removeEventListener('offline', networkChanged); };
}

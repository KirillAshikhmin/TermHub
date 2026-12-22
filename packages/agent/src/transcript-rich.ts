import { RICH_ASSET_LIMIT, type RichActivity, type RichAsset, type RichPlanItem, type RichSource, type RichTaskStatus } from '@termhub/protocol/rich';

type Rec = Record<string, unknown>;
export interface RecordAsset {
  asset: RichAsset;
  index: number;
  callId?: string;
  encoded?: string;
  text?: string;
}
export interface RecordActivity { activity: RichActivity; callId?: string }
export interface RecordRich { assets: RecordAsset[]; activity: RecordActivity[]; sources: RichSource[] }

/** Отдельный предел строки: 20 МиБ base64 занимают почти 27 МиБ. Окно ленты остаётся 4 МиБ. */
export const RICH_RECORD_LIMIT = 32 * 1024 * 1024;
const META_LIMIT = 48 * 1024;
const MAX_ASSETS = 32;
const MAX_ITEMS = 64;

function rec(value: unknown): Rec | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined;
}
function parsed(value: unknown): unknown {
  if (typeof value !== 'string' || !/^[\s]*[\[{]/.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
}
function text(value: unknown, max = 1024): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.trim().slice(0, max);
}
function url(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f]/.test(value)) return undefined;
  try { const u = new URL(value); return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? u.href : undefined; }
  catch { return undefined; }
}
function path(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f]/.test(value)) return undefined;
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  try { const u = new URL(value); const decoded = decodeURIComponent(u.pathname); return u.protocol === 'file:' && (!u.hostname || u.hostname === 'localhost') && !/[\u0000-\u001f]/.test(decoded) ? decoded : undefined; }
  catch { return undefined; }
}
function mime(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(value) && value.length < 128 ? value.toLowerCase() : undefined;
}
function assetKind(type: string | undefined): RichAsset['kind'] {
  return type?.startsWith('image/') ? 'image' : type?.startsWith('audio/') ? 'audio' : type?.startsWith('video/') ? 'video' : 'resource';
}
function basename(value: unknown): string | undefined {
  const local = path(value);
  if (local) return text(local.split('/').at(-1), 256);
  const remote = url(value);
  if (!remote) return undefined;
  try { return text(decodeURIComponent(new URL(remote).pathname.split('/').at(-1) ?? ''), 256); } catch { return undefined; }
}

/** У ImageView свой id, отличный от call_id внешнего exec. Событие принадлежит
 *  только интервалу между вызовом и его выводом. Путь не становится ссылкой на диск. */
export function codexImageView(record: Rec): string | undefined {
  const p = rec(record.payload);
  if (record.type === 'response_item' && p?.type === 'function_call' && p.name === 'view_image')
    return basename(rec(parsed(p.arguments))?.path);
  if (record.type !== 'event_msg' || p?.type !== 'item_completed') return undefined;
  const item = rec(p.item);
  // Даже без имени просмотр занимает место в последовательности картинок.
  return item?.type === 'ImageView' ? basename(item.path) ?? '' : undefined;
}

export function labelViewedImages(assets: RichAsset[], views: string[]): void {
  const images = assets.filter(a => a.kind === 'image');
  if (images.length !== views.length) return;
  let remaining = META_LIMIT - Buffer.byteLength(JSON.stringify(assets));
  images.forEach((image, i) => {
    if (image.name || !views[i]) return;
    const bytes = Buffer.byteLength(JSON.stringify({ name: views[i] }));
    if (bytes > remaining) return;
    image.name = views[i];
    remaining -= bytes;
  });
}

function base64Size(data: string): number | undefined {
  // Проверка не выделяет декодированный многомегабайтный буфер на странице метаданных.
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return undefined;
  return data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/** Картинка по расширению имени — тот же список, что у экрана веба (`chat-rich-content`). */
const IMAGE_NAME_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#]|$)/i;

/** Блок `data:`-URI с base64-телом: медиа-тип и сами байты. */
function dataUri(value: unknown): { mime: string; data: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const comma = value.indexOf(',');
  if (comma <= 0 || comma >= 160 || !/^data:[\w.+-]+\/[\w.+-]+;base64,/.test(value.slice(0, comma + 1))) return undefined;
  const mediaType = mime(value.slice(5, comma - 7));
  if (!mediaType) return undefined;
  return { mime: mediaType, data: value.slice(comma + 1) };
}

/** Codex 0.179 хранит путь в отдельном блоке перед картинкой. Снимаем только
 *  полную тройку, сохраняя индексы блоков и упоминания [Image #N] в тексте.
 *  Путь служит только подписью: байты по-прежнему читаются из транскрипта. */
export function codexUserContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let normalized: unknown[] | undefined;
  for (let i = 1; i < Math.min(content.length - 1, 512); i++) {
    const image = rec(content[i]);
    if (image?.type !== 'input_image') continue;
    const open = rec(content[i - 1]);
    const close = rec(content[i + 1]);
    if (open?.type !== 'input_text' || typeof open.text !== 'string' ||
        close?.type !== 'input_text' || close.text !== '</image>') continue;
    const match = /^<image name=\[Image #\d+\] path="([^"\r\n]+)">$/.exec(open.text);
    if (!match) continue;
    const name = basename(match[1]);
    normalized ??= content.slice();
    normalized[i - 1] = normalized[i + 1] = null;
    if (name && !text(image.name)) normalized[i] = { ...image, name };
  }
  return normalized ?? content;
}

/** Порядок обхода общий для страницы и чтения байтов, номера не зависят от фильтрации. */
function assetsOf(value: unknown): RecordAsset[] {
  const out: RecordAsset[] = [];
  let index = 0;
  let visited = 0;
  const walk = (value: unknown, callId?: string, depth = 0): void => {
    if (depth > 8 || ++visited > 2048 || out.length >= MAX_ASSETS) return;
    if (Array.isArray(value)) { for (const v of value.slice(0, 512)) walk(v, callId, depth + 1); return; }
    const b = rec(value);
    if (!b) return;
    if (b.type === 'tool_result') { walk(parsed(b.content), text(b.tool_use_id, 256), depth + 1); return; }
    const type = text(b.type, 64);
    if (!['image', 'input_image', 'audio', 'input_audio', 'video', 'resource', 'resource_link'].includes(type ?? '')) {
      if (b.content !== undefined) walk(parsed(b.content), callId, depth + 1);
      return;
    }
    const resource = rec(b.resource);
    const source = rec(b.source);
    let data = typeof b.data === 'string' ? b.data : typeof source?.data === 'string' ? source.data : typeof resource?.blob === 'string' ? resource.blob : undefined;
    const rawUri = b.image_url ?? b.url ?? b.uri ?? resource?.uri ?? source?.url;
    let mediaType = mime(b.mimeType ?? b.mime_type ?? source?.media_type ?? resource?.mimeType);
    if (typeof rawUri === 'string' && rawUri.startsWith('data:')) {
      const embedded = dataUri(rawUri);
      if (embedded) {
        mediaType = embedded.mime;
        data = embedded.data;
      }
    }
    const kind = mediaType ? assetKind(mediaType) : type?.includes('image') ? 'image' : type?.includes('audio') ? 'audio' : type === 'video' ? 'video' : 'resource';
    const asset: RichAsset = { kind };
    const name = text(b.name ?? resource?.name, 256) ?? basename(rawUri);
    if (name) asset.name = name;
    if (mediaType) asset.mime = mediaType;
    const part: RecordAsset = { asset, index: index++, ...(callId ? { callId } : {}) };
    const embeddedText = typeof resource?.text === 'string' ? resource.text : undefined;
    if (data !== undefined || embeddedText !== undefined) {
      const size = data !== undefined ? base64Size(data) : Buffer.byteLength(embeddedText!);
      if (size === undefined) asset.unavailable = 'invalid';
      else {
        asset.size = size;
        if (size > RICH_ASSET_LIMIT) asset.unavailable = 'too-large';
        else {
          asset.mime ??= embeddedText !== undefined ? 'text/plain' : 'application/octet-stream';
          asset.ref = { cursor: '', index: part.index };
          if (data !== undefined) part.encoded = data;
          else part.text = embeddedText;
        }
      }
    } else {
      const remote = url(rawUri);
      const local = path(rawUri);
      if (remote) asset.url = remote;
      else if (local) asset.path = local;
      else asset.unavailable = 'unsupported';
    }
    out.push(part);
  };
  walk(value);
  return out;
}

/** Вложения одного вызова opencode: блоки `file` его `state.content`. Берутся только
 *  картинки — по расширению имени файла или пути ввода; тип уточняет mime блока. Байты —
 *  data URI блока; без него остаётся путь файла, который прочитает служба файлов хоста.
 *  Номера вложений общие на всё сообщение (`start` продолжает список прежних вызовов) —
 *  по этим номерам байты отдаёт `readOpencodeAsset`. */
export function opencodePartAssets(input: unknown, content: unknown, start = 0): RecordAsset[] {
  const out: RecordAsset[] = [];
  if (!Array.isArray(content)) return out;
  const arg = rec(input);
  const inputPath = path(arg?.path);
  let index = start;
  for (const item of content.slice(0, 512)) {
    const b = rec(item);
    if (!b || b.type !== 'file') continue;
    const name = text(b.name, 256) ?? (inputPath ? text(inputPath.split('/').at(-1), 256) : undefined);
    // Признак картинки — расширение: так же её узнаёт экран веба.
    if (!IMAGE_NAME_RE.test(name ?? '') && !IMAGE_NAME_RE.test(inputPath ?? '')) continue;
    const embedded = dataUri(b.uri);
    const asset: RichAsset = { kind: 'image' };
    if (name) asset.name = name;
    if (embedded) asset.mime = embedded.mime;
    else {
      const mediaType = mime(b.mime);
      if (mediaType) asset.mime = mediaType;
    }
    const part: RecordAsset = { asset, index: index++ };
    if (embedded) {
      const size = base64Size(embedded.data);
      if (size === undefined) asset.unavailable = 'invalid';
      else {
        asset.size = size;
        if (size > RICH_ASSET_LIMIT) asset.unavailable = 'too-large';
        else {
          asset.ref = { cursor: '', index: part.index };
          part.encoded = embedded.data;
        }
      }
    } else if (inputPath) {
      asset.path = inputPath;
    } else {
      asset.unavailable = 'unsupported';
    }
    out.push(part);
    if (out.length >= MAX_ASSETS) break;
  }
  return out;
}

/** Картинки ответа opencode — по одной группе на вызов. `fromOpencode` раздаёт группы
 *  записям вызовов в порядке их следования, `readOpencodeAsset` тем же обходом находит
 *  байты по номеру. */
export function opencodeAssets(content: unknown): RecordAsset[][] {
  const groups: RecordAsset[][] = [];
  if (!Array.isArray(content)) return groups;
  let index = 0;
  for (const item of content.slice(0, 512)) {
    const part = rec(item);
    if (!part || part.type !== 'tool' || !text(part.name, 64)) continue;
    const state = rec(part.state);
    const found = opencodePartAssets(state?.input, state?.content, index);
    groups.push(found);
    index += found.length;
  }
  return groups;
}

/** Вложения реплики человека в opencode: `files` сообщения несут готовые байты (`data` в
 *  base64), mime, имя и источник (`source.uri`). Картинки берутся по mime или расширению
 *  имени; байты — тем же `ref`, что у вызовов (`readOpencodeAsset`). Без байтов остаётся
 *  путь файла из source.uri. */
export function opencodeUserAssets(files: unknown): RecordAsset[] {
  const out: RecordAsset[] = [];
  if (!Array.isArray(files)) return out;
  let index = 0;
  for (const item of files.slice(0, MAX_ASSETS)) {
    const b = rec(item);
    if (!b) continue;
    const source = rec(b.source);
    const sourcePath = path(source?.uri);
    const name = text(b.name, 256) ?? (sourcePath ? text(sourcePath.split('/').at(-1), 256) : undefined);
    const raw = typeof b.data === 'string' ? b.data : undefined;
    const embedded = raw?.startsWith('data:') ? dataUri(raw) : undefined;
    const mediaType = mime(b.mime) ?? embedded?.mime;
    const isImage = mediaType?.startsWith('image/') === true || IMAGE_NAME_RE.test(name ?? '');
    if (!isImage) continue;
    const encoded = embedded?.data ?? (raw !== undefined && !raw.startsWith('data:') ? raw : undefined);
    const asset: RichAsset = { kind: 'image' };
    if (name) asset.name = name;
    if (mediaType) asset.mime = mediaType;
    const part: RecordAsset = { asset, index: index++ };
    if (encoded !== undefined) {
      const size = base64Size(encoded);
      if (size === undefined) asset.unavailable = 'invalid';
      else {
        asset.size = size;
        if (size > RICH_ASSET_LIMIT) asset.unavailable = 'too-large';
        else {
          asset.ref = { cursor: '', index: part.index };
          part.encoded = encoded;
        }
      }
    } else if (sourcePath) {
      asset.path = sourcePath;
    } else {
      asset.unavailable = 'unsupported';
    }
    out.push(part);
  }
  return out;
}

function status(value: unknown): RichTaskStatus | undefined {
  return ['pending', 'in_progress', 'completed', 'deleted'].includes(String(value)) ? value as RichTaskStatus : undefined;
}
function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, MAX_ITEMS).map((v) => text(v, 256)).filter((v): v is string => !!v);
}
function task(value: unknown): Extract<RichActivity, { kind: 'task' }> | undefined {
  const b = rec(value);
  const id = text(b?.id ?? b?.taskId ?? b?.task_id, 256);
  if (!b || !id) return undefined;
  const item: Extract<RichActivity, { kind: 'task' }> = { kind: 'task', id };
  const fields = { subject: text(b.subject), description: text(b.description, 2048), activeForm: text(b.activeForm ?? b.active_form), owner: text(b.owner, 256), status: status(b.status), blocks: strings(b.blocks ?? b.addBlocks), blockedBy: strings(b.blockedBy ?? b.addBlockedBy) };
  for (const [key, val] of Object.entries(fields)) if (val !== undefined) Object.assign(item, { [key]: val });
  return item;
}
function callActivity(name: unknown, input: unknown): RichActivity | undefined {
  const args = rec(parsed(input));
  if (!args) return undefined;
  const simple = typeof name === 'string' ? name.split('.').at(-1) : '';
  if (simple === 'TaskUpdate') return task(args);
  if (simple !== 'update_plan' && simple !== 'TodoWrite') return undefined;
  const list = simple === 'TodoWrite' ? args.todos : args.plan;
  if (!Array.isArray(list)) return undefined;
  const items: RichPlanItem[] = [];
  for (const raw of list.slice(0, MAX_ITEMS)) {
    const b = rec(raw);
    const label = text(b?.step ?? b?.content);
    const state = status(b?.status);
    if (!label || !state) continue;
    const activeForm = text(b?.activeForm);
    items.push({ text: label, status: state, ...(activeForm ? { activeForm } : {}) });
  }
  const explanation = text(args.explanation, 2048);
  return { kind: 'plan', items, ...(explanation ? { explanation } : {}) };
}

export function richRecord(record: Rec, agent: 'claude' | 'codex'): RecordRich {
  const out: RecordRich = { assets: [], activity: [], sources: [] };
  const p = rec(record.payload);
  const message = rec(record.message);
  let content: unknown;
  if (agent === 'claude' && (record.type === 'assistant' || record.type === 'user')) content = message?.content;
  if (agent === 'codex' && record.type === 'response_item' && p) {
    if (p.type === 'message' && p.role === 'user') content = codexUserContent(p.content);
    else if (p.type === 'message' && p.role === 'assistant') content = p.content;
    else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') content = parsed(p.output);
    else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const activity = callActivity(p.name, p.arguments ?? p.input);
      if (activity) out.activity.push({ activity, callId: text(p.call_id, 256) });
    } else if (p.type === 'agent_message') {
      const author = text(p.author, 256);
      const words = richText(p.content).slice(0, 8192);
      const recipient = text(p.recipient, 256);
      if (author && words) out.activity.push({ activity: { kind: 'agent-message', author, text: words, ...(recipient ? { recipient } : {}) } });
    }
  }
  out.assets = assetsOf(content);
  if (agent === 'codex' && (p?.type === 'function_call_output' || p?.type === 'custom_tool_call_output')) {
    const callId = text(p.call_id, 256);
    for (const part of out.assets) part.callId = callId;
  }
  if (agent === 'claude' && Array.isArray(content)) {
    for (const raw of content.slice(0, 512)) {
      const b = rec(raw);
      if (b?.type === 'tool_use') {
        const activity = callActivity(b.name, b.input);
        if (activity) out.activity.push({ activity, callId: text(b.id, 256) });
      } else if (b?.type === 'tool_result') {
        const meta = rec(record.toolUseResult ?? record.tool_use_result);
        const body = rec(parsed(b.content)) ?? (Array.isArray(b.content) ? rec(parsed(richText(b.content))) : undefined);
        const created = task(meta?.task ?? body?.task);
        if (created) out.activity.push({ activity: created, callId: text(b.tool_use_id, 256) });
      }
    }
  }
  if (agent === 'codex' && record.type === 'event_msg' && p?.type === 'item_completed') {
    const item = rec(p.item);
    if (item?.type === 'SubAgentActivity') {
      const id = text(item.agent_thread_id, 256) ?? text(item.agent_path, 256);
      const name = text(item.agent_path, 256);
      const state = text(item.kind);
      if (id && ['started', 'interacted', 'completed', 'interrupted', 'failed'].includes(state ?? '')) {
        const a: Extract<RichActivity, { kind: 'agent' }> = { kind: 'agent', id, status: state as Extract<RichActivity, { kind: 'agent' }>['status'] };
        if (name) { a.name = name; const parent = name.slice(0, name.lastIndexOf('/')); if (parent) a.parent = parent; }
        const model = text(item.model, 128); const reasoning = text(item.reasoning_effort, 128);
        if (model) a.model = model;
        if (reasoning) a.reasoningEffort = reasoning;
        out.activity.push({ activity: a });
      }
    }
    if (item?.type === 'CollabAgentToolCall') {
      const states = rec(item.agents_states);
      for (const [rawId, value] of Object.entries(states ?? {}).slice(0, MAX_ITEMS)) {
        const id = text(rawId, 256);
        const state = text(rec(value)?.status ?? value);
        const mapped = state === 'completed' ? 'completed' : state === 'running' ? 'running' : state === 'errored' || state === 'failed' ? 'failed' : state === 'shutdown' || state === 'interrupted' ? 'interrupted' : undefined;
        if (id && mapped) out.activity.push({ activity: { kind: 'agent', id, status: mapped } });
      }
    }
    if ((item?.type === 'WebSearch' || (item?.type === 'Extension' && item.kind === 'web.search')) && Array.isArray(item.results)) {
      for (const value of item.results.slice(0, MAX_ITEMS)) {
        const b = rec(value); const id = text(b?.ref_id, 256);
        if (!b || !id) continue;
        const source: RichSource = { id };
        const title = text(b.title); const link = url(b.url); const snippet = text(b.snippet, 2048);
        if (title) source.title = title;
        if (link) source.url = link;
        if (snippet) source.snippet = snippet;
        out.sources.push(source);
      }
    }
  }
  // Бюджет общий для строки, включая сотни источников/задач и многобайтные подписи.
  let remaining = META_LIMIT;
  const fits = (value: unknown): boolean => { const bytes = Buffer.byteLength(JSON.stringify(value)); if (bytes > remaining) return false; remaining -= bytes; return true; };
  out.assets = out.assets.filter((part) => fits(part.asset));
  out.sources = out.sources.filter(fits);
  out.activity = out.activity.slice(0, MAX_ITEMS).filter((event) => {
    if (event.activity.kind === 'plan') {
      while (event.activity.items.length && Buffer.byteLength(JSON.stringify(event)) > remaining) event.activity.items.pop();
    }
    return fits(event);
  });
  return out;
}

/** Читаемый текст структурированного вывода: бинарные строки сюда не попадают. */
export function richText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.slice(0, 512).map(richText).filter(Boolean).join('\n');
  const b = rec(value);
  if (!b) return '';
  if (typeof b.text === 'string') return b.text;
  if (b.content !== undefined) return richText(b.content);
  return '';
}

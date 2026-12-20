// Лента opencode: страница беседы из общей базы фонового сервера (`session_message`).
// Форма ответа та же, что у файловой ленты (`readFeed`): записи от старых к новым, курсоры
// краёв, `bof`/`eof`, пределы страницы и ответа — общие, из `transcript-feed`.
//
// Курсор — `<беседа>:<seq>`. Строки беседы упорядочены `seq` (уникален в беседе, растёт, но
// идёт с пропусками), поэтому `seq` здесь — то же, что смещение строки в файле: `before`
// читает строки строго до него, `after` — начиная с него, `around` делит на «до» и «с».
// Беседа в курсоре — тот же признак, что inode у файла: курсор другой беседы панели не
// попадёт в середину чужой ленты, а получит `cursor-stale`.
//
// Ответ модели — одна строка, которая растёт, пока он пишется. Такая строка в самом конце
// беседы — то же, что недописанная строка файла: курсор остаётся перед ней, и в ленту она
// приедет целиком, когда допишется. Застрявшая посреди беседы (сервер упал на полуслове)
// уже история и читается как есть.

import type { DatabaseSync } from 'node:sqlite';
import { RICH_ASSET_CHUNK, type AssetChunkResult } from '@termhub/protocol/rich';
import { isSchemaError, opencodeDbExists, openOpencodeDb } from './opencode-db.js';
import { opencodeAssets, opencodeUserAssets } from './transcript-rich.js';
import {
  fromOpencode,
  limitOf,
  weigh,
  RESPONSE_LIMIT,
  type FeedEntry,
  type FeedFailure,
  type FeedOptions,
  type FeedPage,
} from './transcript-feed.js';

/** Сколько строк берётся из базы за раз: страница из сотни записей обычно укладывается в
 *  одну-две порции, а строки без записей (служебные) не заставляют ходить по одной. */
const BATCH = 100;

const LAST_SQL = 'SELECT seq, type, data, id FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 1';
const ROW_SQL = 'SELECT type, data, id FROM session_message WHERE session_id = ? AND seq = ?';
const PART_SQL = 'SELECT data FROM session_part WHERE message_id = ? ORDER BY ordinal';
const BACK_SQL =
  'SELECT seq, type, data, id FROM session_message WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?';
const FWD_SQL =
  'SELECT seq, type, data, id FROM session_message WHERE session_id = ? AND seq >= ? AND seq < ? ORDER BY seq ASC LIMIT ?';

/** Части ответа по сообщению (схема ≥2.4); таблицы нет (2.2) — пусто. */
function partReader(conn: DatabaseSync): ((id: string) => Array<Record<string, unknown>>) | null {
  try {
    if (!conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get()) return null;
    const stmt = conn.prepare(PART_SQL);
    return (id: string) => {
      const rows = stmt.all(id) as Array<{ data: string }>;
      const out: Array<Record<string, unknown>> = [];
      for (const r of rows) {
        try { out.push(JSON.parse(r.data)); } catch {}
      }
      return out;
    };
  } catch {
    return null;
  }
}

/** Строка беседы, разобранная в записи ленты. */
interface Row {
  seq: number;
  entries: FeedEntry[];
  broken: boolean;
}

/** Кусок беседы в одну сторону: строки по порядку беседы и дошли ли до её края. */
interface Slice {
  rows: Row[];
  /** Строк за краем куска в эту сторону больше нет. */
  edge: boolean;
}

/** Страница беседы `session` из базы `db`. Не бросает: сбой — причина отказа. */
export async function readOpencodeFeed(
  db: string,
  session: string,
  opts: FeedOptions = {},
): Promise<FeedPage | FeedFailure> {
  try {
    if (!(await opencodeDbExists(db))) return fail('no-transcript', `no opencode database ${db}`);
  } catch (err) {
    return fail('lookup-failed', `cannot stat ${db}: ${String(err)}`);
  }
  let conn: DatabaseSync;
  try {
    conn = await openOpencodeDb(db);
  } catch (err) {
    return fail('lookup-failed', `cannot open ${db}: ${String(err)}`);
  }
  try {
    return page(conn, session, opts);
  } catch (err) {
    if (isSchemaError(err)) return fail('unknown-format', `opencode database ${db} has an unknown schema: ${String(err)}`);
    return fail('lookup-failed', `cannot read ${db}: ${String(err)}`);
  } finally {
    conn.close();
  }
}

function page(conn: DatabaseSync, session: string, opts: FeedOptions): FeedPage | FeedFailure {
  const limit = limitOf(opts.limit);
  const end = endOf(conn, session);
  // Части ответа (текст, мышление, вызов) у opencode ≥2.4 лежат в `session_part`, а не в теле
  // `session_message` (там `content` пуст). У старой схемы (2.2) таблицы нет — тогда части
  // внутри строки, и запрос просто не выполняется.
  const partsOf = partReader(conn) ?? (() => []);
  const parseRow = (r: Record<string, unknown>): Row => parse(r, partsOf(String(r.id)));
  const raw = opts.around ?? opts.before ?? opts.after;
  const at = raw === undefined ? end : cursorOf(raw, session, end);
  if (at === null) return fail('cursor-stale', `cursor ${raw} is not from opencode session ${session}`);
  if (opts.around !== undefined) {
    // Половина лимита до записи и половина от неё — как у файловой ленты.
    const half = Math.floor(limit / 2);
    const back = half > 0 ? take(session, backSlice(conn, session, at, half, partsOf), half, true, at) : null;
    const fwd = take(session, fwdSlice(conn, session, at, end, limit - half, partsOf), limit - half, false, at);
    return {
      ok: true,
      agent: 'opencode',
      entries: [...(back?.entries ?? []), ...fwd.entries],
      head: back && back.entries.length > 0 ? back.head : fwd.head,
      tail: fwd.entries.length > 0 ? fwd.tail : (back?.tail ?? fwd.tail),
      bof: back ? back.edge : !hasBefore(conn, session, at),
      eof: fwd.edge,
      skipped: (back?.skipped ?? 0) + fwd.skipped,
    };
  }
  if (opts.after !== undefined) {
    const fwd = take(session, fwdSlice(conn, session, at, end, limit, partsOf), limit, false, at);
    return { ok: true, agent: 'opencode', ...fwd, bof: !hasBefore(conn, session, at), eof: fwd.edge };
  }
  // Хвост и `before` — один и тот же кусок назад: у хвоста он от границы читаемого.
  const back = take(session, backSlice(conn, session, at, limit, partsOf), limit, true, at);
  return { ok: true, agent: 'opencode', ...back, bof: back.edge, eof: at >= end };
}

/** Граница читаемого: за последней строкой беседы, а если та ещё пишется — перед ней. */
function endOf(conn: DatabaseSync, session: string): number {
  const last = conn.prepare(LAST_SQL).get(session);
  if (!last) return 0;
  // Части для границы не нужны: решения `pending` по ним не бывает (пишется только время/ошибка).
  const row = parse(last, []);
  return fromOpencode(String(last.type), String(last.data), String(last.id)).pending ? row.seq : row.seq + 1;
}

function hasBefore(conn: DatabaseSync, session: string, at: number): boolean {
  return conn.prepare(BACK_SQL).all(session, at, 1).length > 0;
}

/** Курсор — `<беседа>:<seq>`. Чужая беседа, неразобранный курсор или `seq` за границей
 *  читаемого (строки откатили) — `cursor-stale`, и клиент берёт хвост заново. */
function cursorOf(raw: string, session: string, end: number): number | null {
  const parts = /^(.+):(\d+)$/.exec(raw);
  if (!parts || parts[1] !== session) return null;
  const seq = Number(parts[2]);
  return seq > end ? null : seq;
}

function cursor(session: string, seq: number): string {
  return `${session}:${seq}`;
}

/** Строки до `at`, от поздних к ранним порциями, пока не наберётся записей на страницу. */
function backSlice(conn: DatabaseSync, session: string, at: number, limit: number, partsOf: (id: string) => Array<Record<string, unknown>>): Slice {
  const rows: Row[] = [];
  let bound = at;
  let count = 0;
  for (;;) {
    const batch = conn.prepare(BACK_SQL).all(session, bound, BATCH);
    for (const r of batch) {
      const row = parse(r, partsOf(String(r.id)));
      rows.unshift(row);
      count += row.entries.length;
    }
    if (batch.length < BATCH) return { rows, edge: true };
    bound = rows[0].seq;
    if (count >= limit) return { rows, edge: false };
  }
}

/** Строки с `at` и до границы читаемого, от ранних к поздним. */
function fwdSlice(conn: DatabaseSync, session: string, at: number, end: number, limit: number, partsOf: (id: string) => Array<Record<string, unknown>>): Slice {
  const rows: Row[] = [];
  let from = at;
  let count = 0;
  for (;;) {
    const batch = conn.prepare(FWD_SQL).all(session, from, end, BATCH);
    for (const r of batch) {
      const row = parse(r, partsOf(String(r.id)));
      rows.push(row);
      count += row.entries.length;
    }
    if (batch.length < BATCH) return { rows, edge: true };
    from = rows[rows.length - 1].seq + 1;
    if (count >= limit) return { rows, edge: false };
  }
}

function parse(r: Record<string, unknown>, parts: Array<Record<string, unknown>>): Row {
  const seq = Number(r.seq);
  const parsed = fromOpencode(String(r.type), String(r.data), String(r.id), parts);
  return { seq, entries: parsed.entries, broken: parsed.broken };
}

/** Часть страницы из куска: обрезка по лимиту и потолку ответа, курсоры краёв. Правила
 *  файловой ленты: записи одной строки не делятся между страницами, первая строка берётся
 *  всегда, а строки без записей (служебные) курсор проходит — иначе клиент упирался бы в их
 *  полосу. `head` — первая взятая строка, `tail` — следующий за последней взятой `seq`;
 *  не взято ничего — оба курсора остаются на `at`. `edge` — дошли до края беседы в сторону
 *  чтения и взяли всё прочитанное. */
function take(
  session: string,
  slice: Slice,
  limit: number,
  fromBack: boolean,
  at: number,
): { entries: FeedEntry[]; head: string; tail: string; edge: boolean; skipped: number } {
  const rows = slice.rows;
  const step = fromBack ? -1 : 1;
  let taken = 0;
  let bytes = 0;
  let stop = fromBack ? rows.length : -1;
  for (let i = fromBack ? rows.length - 1 : 0; i >= 0 && i < rows.length; i += step) {
    const weight = rows[i].entries.reduce((n, e) => n + weigh(e), 0);
    if (taken > 0 && (taken + rows[i].entries.length > limit || bytes + weight > RESPONSE_LIMIT)) break;
    taken += rows[i].entries.length;
    bytes += weight;
    stop = i;
  }
  const kept = fromBack ? rows.slice(stop) : rows.slice(0, stop + 1);
  const entries: FeedEntry[] = [];
  let skipped = 0;
  for (const row of kept) {
    if (row.broken) skipped += 1;
    // Курсор записи — её строка: у всех записей строки он общий, как в файловой ленте.
    for (const entry of row.entries) {
      entry.cursor = cursor(session, row.seq);
      // Вложение читается по курсору строки: номер вложения — общий в сообщении.
      for (const asset of entry.assets ?? []) if (asset.ref) asset.ref.cursor = entry.cursor;
    }
    entries.push(...row.entries);
  }
  return {
    entries,
    head: cursor(session, kept.length > 0 ? kept[0].seq : at),
    tail: cursor(session, kept.length > 0 ? kept[kept.length - 1].seq + 1 : at),
    edge: slice.edge && kept.length === rows.length,
    skipped,
  };
}

function fail(reason: FeedFailure['reason'], detail: string): FeedFailure {
  return { ok: false, reason, detail };
}

/** Байты вложения беседы opencode. Курсор — `<беседа>:<seq>`, индекс — общий номер
 *  картинки в сообщении (тот же список, что `fromOpencode` раздал записям ленты). Строка
 *  читается заново, data URI декодируется по нужной области — как `readAsset` файловой
 *  ленты. Не бросает: сбой — отказ в форме протокола. */
export async function readOpencodeAsset(
  db: string,
  session: string,
  cursor: string,
  index: number,
  offset = 0,
): Promise<AssetChunkResult> {
  const fail = (reason: string, detail: string): AssetChunkResult => ({ ok: false, reason, detail });
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(offset) || offset < 0)
    return fail('invalid-request', 'asset index and offset must be non-negative safe integers');
  const seq = cursorOf(cursor, session, Number.MAX_SAFE_INTEGER);
  if (seq === null) return fail('cursor-stale', `asset cursor ${cursor} is not from opencode session ${session}`);
  let conn: DatabaseSync;
  try {
    if (!(await opencodeDbExists(db))) return fail('no-transcript', `no opencode database ${db}`);
    conn = await openOpencodeDb(db);
  } catch (err) {
    return fail('lookup-failed', `cannot open ${db}: ${String(err)}`);
  }
  try {
    const row = conn.prepare(ROW_SQL).get(session, seq) as { type: string; data: string; id: string } | undefined;
    if (!row) return fail('cursor-stale', 'asset record is unavailable');
    const parts = (partReader(conn) ?? (() => []))(row.id);
    let raw: unknown;
    try { raw = JSON.parse(row.data); } catch { return fail('cursor-stale', 'asset record is unreadable'); }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      return fail('cursor-stale', 'asset record is unreadable');
    const rec = raw as Record<string, unknown>;
    const content = parts.length > 0 ? parts : (Array.isArray(rec.content) ? rec.content : []);
    // У реплики человека вложения — `files` сообщения, у ответа — картинки вызовов.
    const list = row.type === 'user' ? opencodeUserAssets(rec.files) : opencodeAssets(content).flat();
    const part = list.find((p) => p.index === index);
    if (!part) return fail('asset-unavailable', 'asset index is unavailable');
    if (part.asset.unavailable) return fail(part.asset.unavailable, 'asset is unavailable');
    if (!part.asset.ref || part.encoded === undefined) return fail('asset-unavailable', 'asset has no embedded bytes');
    const size = part.asset.size!;
    if (offset > size) return fail('invalid-request', 'asset offset is beyond its end');
    const end = Math.min(size, offset + RICH_ASSET_CHUNK);
    // Декодируется только нужная область; начало base64 выравнивается на тройку байтов.
    const first = Math.floor(offset / 3) * 3;
    const encoded = part.encoded.slice(first / 3 * 4, Math.ceil(end / 3) * 4);
    const chunk = Buffer.from(encoded, 'base64').subarray(offset - first, end - first);
    return {
      ok: true,
      mime: part.asset.mime ?? 'application/octet-stream',
      size,
      offset,
      data: chunk.toString('base64'),
      eof: end === size,
    };
  } catch {
    return fail('lookup-failed', 'asset could not be read');
  } finally {
    conn.close();
  }
}

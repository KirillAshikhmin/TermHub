// Расход сессии opencode из базы бесед: строки `assistant` несут токены своего вызова
// (`data.tokens`), метки — время. Нарастающих итогов в строках нет, поэтому total — сумма
// по вызовам; «сегодня» — сумма по локальному дню. Контекст — вход последнего вызова
// (вход мимо кэша плюс прочитанное из кэша), предела окна opencode не называет.
//
// База открывается на чтение ровно на один запрос, как у ленты; кэша между вызовами нет —
// окно расхода опрашивает не чаще раза в 30 с, а строк в беседе — сотни.

import type { DatabaseSync } from 'node:sqlite';
import { isSchemaError, opencodeDbExists, openOpencodeDb } from './opencode-db.js';
import { ACTIVE_GAP_MS, dayKey, type UsagePage, type UsageTotals } from './transcript-usage.js';
import type { FeedFailure } from './transcript-feed.js';

const ROWS_SQL =
  'SELECT type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq ASC';

function empty(): UsageTotals {
  return { input: 0, cached: 0, cacheWrite: 0, output: 0, turns: 0, activeMs: 0 };
}

/** Токены вызова из тела строки `assistant`; битое тело — нули (расход — оценка). */
function tokensOf(data: string): { input: number; output: number; cached: number; cacheWrite: number } {
  try {
    const rec = JSON.parse(data) as { tokens?: { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } } };
    const t = rec?.tokens ?? {};
    const cache = t.cache ?? {};
    const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
    return { input: n(t.input), output: n(t.output), cached: n(cache.read), cacheWrite: n(cache.write) };
  } catch {
    return { input: 0, output: 0, cached: 0, cacheWrite: 0 };
  }
}

/** Расход беседы `session` из базы `db`. Не бросает: сбой — причина отказа. */
export async function readOpencodeUsage(
  db: string,
  session: string,
  now: number = Date.now(),
): Promise<UsagePage | FeedFailure> {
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
    const rows = conn.prepare(ROWS_SQL).all(session) as Array<{ type: string; data: string; time_created: number }>;
    const total = empty();
    const today = empty();
    let started = 0;
    let last = 0;
    let prev: number | undefined;
    let context: { used: number; limit?: number } | undefined;
    const todayKey = dayKey(now);
    for (const row of rows) {
      const ts = Number(row.time_created);
      if (Number.isFinite(ts) && ts > 0) {
        started = started === 0 ? ts : Math.min(started, ts);
        last = Math.max(last, ts);
        if (prev !== undefined && ts - prev <= ACTIVE_GAP_MS) total.activeMs += ts - prev;
        prev = ts;
      }
      if (row.type !== 'assistant') continue;
      const tokens = tokensOf(row.data);
      // total — за всё время, today — его часть по локальному дню.
      for (const bucket of [total, dayKey(ts) === todayKey ? today : null]) {
        if (!bucket) continue;
        bucket.input += tokens.input;
        bucket.output += tokens.output;
        bucket.cached += tokens.cached;
        bucket.cacheWrite += tokens.cacheWrite;
        bucket.turns += 1;
      }
      // Пока ответ не дописан, его вход ещё не записан (нули): контекст показываем по
      // последнему вызову с ненулевым входом — это лучшая оценка, которая есть.
      if (tokens.input + tokens.cached > 0) context = { used: tokens.input + tokens.cached };
    }
    return {
      ok: true,
      agent: 'opencode',
      total,
      today,
      started,
      last,
      ...(context ? { context } : {}),
    };
  } catch (err) {
    if (isSchemaError(err)) return fail('unknown-format', `opencode database ${db} has an unknown schema: ${String(err)}`);
    return fail('lookup-failed', `cannot read ${db}: ${String(err)}`);
  } finally {
    conn.close();
  }
}

function fail(reason: FeedFailure['reason'], detail: string): FeedFailure {
  return { ok: false, reason, detail };
}

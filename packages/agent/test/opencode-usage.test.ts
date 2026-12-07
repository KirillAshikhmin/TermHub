// Шов один: readOpencodeUsage() над подложенной базой во временном каталоге. Живого
// opencode, tmux и сети нет. Формы строк сняты с живой базы 2.4.5: `assistant` несёт
// `data.tokens` своего вызова.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readOpencodeUsage } from '../src/opencode-usage.js';
import { dayKey } from '../src/transcript-usage.js';
import type { FeedFailure, UsagePage } from '../src/transcript-usage.js';

const SES = 'ses_usage';
const DAY = Date.UTC(2026, 11, 6, 10); // «сегодня» для подменённого now

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-ocusage-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const db = (name: string, rows: Array<{ seq: number; type: string; data: unknown; at: number }>): string => {
  const file = path.join(dir, `${name}.db`);
  const conn = new DatabaseSync(file);
  conn.exec(
    'CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, ' +
      'seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)',
  );
  const put = conn.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const r of rows) {
    put.run(`msg_${r.seq}`, SES, r.type, r.seq, r.at, r.at, typeof r.data === 'string' ? r.data : JSON.stringify(r.data));
  }
  conn.close();
  return file;
};

const answer = (seq: number, tokens: object, at: number): { seq: number; type: string; data: unknown; at: number } => ({
  seq, type: 'assistant', at,
  data: { time: { created: at, completed: at + 1 }, agent: 'build', model: { id: 'm' }, tokens },
});

const page = (r: UsagePage | FeedFailure): UsagePage => {
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r as UsagePage;
};

describe('readOpencodeUsage', () => {
  it('суммирует токены вызовов, сегодня — по локальному дню, контекст — последний вызов', async () => {
    const file = db('main', [
      { seq: 1, type: 'user', data: {}, at: DAY - 1000 },
      answer(2, { input: 100, output: 20, cache: { read: 10, write: 5 } }, DAY - 900),
      answer(3, { input: 200, output: 40, cache: { read: 0, write: 0 } }, DAY - 800),
    ]);
    const r = page(await readOpencodeUsage(file, SES, DAY));
    expect(r.agent).toBe('opencode');
    expect(r.total).toMatchObject({ input: 300, output: 60, cached: 10, cacheWrite: 5, turns: 2 });
    expect(r.today).toMatchObject({ input: 300, output: 60, turns: 2 });
    expect(r.started).toBe(DAY - 1000);
    expect(r.last).toBe(DAY - 800);
    expect(r.context).toEqual({ used: 200 });
  });

  it('вчерашние вызовы в «сегодня» не входят, в total — входят', async () => {
    const yesterday = DAY - 24 * 60 * 60 * 1000;
    const file = db('days', [
      answer(2, { input: 100, output: 1 }, yesterday),
      answer(3, { input: 200, output: 2 }, DAY - 500),
    ]);
    const r = page(await readOpencodeUsage(file, SES, DAY));
    expect(r.total.input).toBe(300);
    expect(r.today.input).toBe(200);
    expect(r.today.turns).toBe(1);
  });

  it('битое тело строки — нули, а не отказ', async () => {
    const file = db('broken', [
      answer(2, { input: 100, output: 1 }, DAY - 500),
      { seq: 3, type: 'assistant', data: '{oops', at: DAY - 400 },
    ]);
    const r = page(await readOpencodeUsage(file, SES, DAY));
    expect(r.total.input).toBe(100);
    // Контекст — последний вызов с ненулевым входом; битая строка его не обнуляет.
    expect(r.context).toEqual({ used: 100 });
  });

  it('без ответов — пустые итоги без контекста', async () => {
    const file = db('empty', [{ seq: 1, type: 'user', data: {}, at: DAY }]);
    const r = page(await readOpencodeUsage(file, SES, DAY));
    expect(r.total.turns).toBe(0);
    expect(r.context).toBeUndefined();
  });

  it('активное время — сумма промежутков короче паузы', async () => {
    const t0 = DAY - 10 * 60 * 1000;
    const file = db('active', [
      { seq: 1, type: 'user', data: {}, at: t0 },
      answer(2, { input: 1 }, t0 + 60_000),
      answer(3, { input: 1 }, t0 + 120_000),
      // Простой дольше ACTIVE_GAP_MS: этот промежуток в работу не входит.
      answer(4, { input: 1 }, t0 + 120_000 + 6 * 60 * 1000),
    ]);
    const r = page(await readOpencodeUsage(file, SES, DAY));
    expect(r.total.activeMs).toBe(120_000);
  });

  it('базы нет — no-transcript', async () => {
    const r = await readOpencodeUsage(path.join(dir, 'missing.db'), SES, DAY);
    expect(r).toMatchObject({ ok: false, reason: 'no-transcript' });
  });
});

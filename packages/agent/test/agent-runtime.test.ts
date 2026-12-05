import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStructuredActivity, type ActivityPlace, type ActivityGeneration } from '../src/agent-runtime.js';

const START = Date.parse('2026-11-29T10:00:01.000Z');
const FIXTURE = new URL('./fixtures/runtime/codex-started.jsonl', import.meta.url);
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'termhub-runtime-'));
  dirs.push(dir);
  const file = path.join(dir, 'rollout.jsonl');
  copyFileSync(FIXTURE, file);
  let now = START + 2000;
  let generation: ActivityGeneration | undefined = { id: 'pid-1:start-1', startedAt: START - 1000 };
  const read = createStructuredActivity({ now: () => now, generation: async () => generation });
  const place: ActivityPlace = { agent: 'codex', session: 'work', pane: 'work:@1.%1', file };
  return { file, read, place, clock: (at: number) => { now = at; }, generation: (value: ActivityGeneration | undefined) => { generation = value; } };
}

function event(type: string, fields: Record<string, unknown> = {}, at = START + 1000): string {
  return `${JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type, ...fields } })}\n`;
}

describe('Codex lifecycle из текущего корневого транскрипта', () => {
  it('task_started работает; неуспех инструмента и чужое завершение не заканчивают ход', async () => {
    const f = fixture();
    expect(await f.read(f.place)).toEqual({ kind: 'working', source: 'codex-transcript', at: START, observedAt: START + 2000, turn: 'fixture-turn-1' });
    appendFileSync(f.file, event('task_complete', { turn_id: 'other-turn' }));
    appendFileSync(f.file, event('error', { turn_id: 'fixture-turn-1', message: 'tool failed but turn continues' }));
    expect(await f.read(f.place)).toMatchObject({ kind: 'working', turn: 'fixture-turn-1' });
    appendFileSync(f.file, event('task_complete', { root_turn_id: 'fixture-turn-1' }));
    expect(await f.read(f.place)).toMatchObject({ kind: 'idle', at: START + 1000, turn: 'fixture-turn-1' });
  });

  it('task_complete.error завершает с ошибкой; новый ход её снимает; turn_aborted закрывает только свой ход', async () => {
    const f = fixture();
    appendFileSync(f.file, event('task_complete', { turn_id: 'fixture-turn-1', error: { message: 'Model at capacity' } }));
    expect(await f.read(f.place)).toMatchObject({ kind: 'error', message: 'Model at capacity' });
    appendFileSync(f.file, event('task_started', { turn_id: 'fixture-turn-2' }, START + 2000));
    expect(await f.read(f.place)).toEqual({ kind: 'working', source: 'codex-transcript', at: START + 2000, observedAt: START + 2000, turn: 'fixture-turn-2' });
    appendFileSync(f.file, event('turn_aborted', { turn_id: 'fixture-turn-1' }, START + 2000));
    expect(await f.read(f.place)).toMatchObject({ kind: 'working' });
    appendFileSync(f.file, event('turn_aborted', { root_turn_id: 'fixture-turn-2' }, START + 2000));
    expect(await f.read(f.place)).toMatchObject({ kind: 'idle', turn: 'fixture-turn-2' });
  });

  it('недописанная JSON-строка не меняет состояние; прочитанный файл не освежает время события', async () => {
    const f = fixture();
    const working = await f.read(f.place);
    const complete = event('task_complete', { turn_id: 'fixture-turn-1' });
    appendFileSync(f.file, complete.slice(0, -1));
    f.clock(START + 3000);
    expect(await f.read(f.place)).toEqual(working);
    appendFileSync(f.file, '\n');
    expect(await f.read(f.place)).toMatchObject({ kind: 'idle', observedAt: START + 3000 });
    f.clock(START + 4000);
    expect(await f.read(f.place)).toMatchObject({ observedAt: START + 3000 });
  });

  it('прошлое поколение процесса, пропавший процесс и давнее событие не становятся текущими', async () => {
    const f = fixture();
    expect(await f.read(f.place)).toMatchObject({ kind: 'working' });
    f.generation({ id: 'pid-2:start-2', startedAt: START + 2000 });
    expect(await f.read(f.place)).toBeUndefined();
    appendFileSync(f.file, event('task_started', { turn_id: 'new-generation' }, START + 2000));
    expect(await f.read(f.place)).toMatchObject({ kind: 'working', turn: 'new-generation' });
    f.generation(undefined);
    expect(await f.read(f.place)).toBeUndefined();
    f.generation({ id: 'pid-2:start-2', startedAt: START + 2000 });
    f.clock(START + 10 * 60 * 1000);
    expect(await f.read(f.place)).toBeUndefined();
  });

  it('смена файла, inode, обрезка и переписанный хвост сбрасывают незавершённый ход', async () => {
    for (const change of ['file', 'inode', 'truncate', 'rewrite'] as const) {
      const f = fixture();
      expect(await f.read(f.place)).toMatchObject({ kind: 'working' });
      const head = readFileSync(FIXTURE, 'utf8').split('\n')[0] + '\n';
      let next = head + event('task_complete', { turn_id: 'fixture-turn-1' });
      if (change === 'rewrite') next = next.padEnd(readFileSync(f.file).length, '\n');
      if (change === 'file') {
        f.place.file = path.join(path.dirname(f.file), 'new.jsonl');
        writeFileSync(f.place.file, next);
      } else if (change === 'inode') {
        renameSync(f.file, `${f.file}.old`);
        writeFileSync(f.file, next);
      } else writeFileSync(f.file, next);
      expect(await f.read(f.place), change).toBeUndefined();
    }
  });

  it('вложенный поток, событие без ID, незнакомое или будущее время не угадываются', async () => {
    const f = fixture();
    const head = readFileSync(FIXTURE, 'utf8').split('\n')[0]!;
    writeFileSync(f.file, head + '\n' + event('task_started') + event('task_started', { turn_id: 'future' }, START + 3600_000));
    expect(await f.read(f.place)).toBeUndefined();
    writeFileSync(f.file, readFileSync(FIXTURE, 'utf8').replace('"source":"cli"', '"source":{"subagent":"worker"}'));
    expect(await f.read(f.place)).toBeUndefined();
  });

  it('чтение ограничено хвостом: начало за пределом окна не достраивается догадкой', async () => {
    const f = fixture();
    appendFileSync(f.file, `{"ignored":"${'x'.repeat(1024 * 1024)}"}\n` + event('task_complete', { turn_id: 'fixture-turn-1' }));
    expect(await f.read(f.place)).toBeUndefined();
    appendFileSync(f.file, event('task_started', { root_turn_id: 'tail-turn' }));
    expect(await f.read(f.place)).toMatchObject({ kind: 'working', turn: 'tail-turn' });
  });
});

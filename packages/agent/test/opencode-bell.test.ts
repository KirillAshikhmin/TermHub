// Детектор звонка opencode: чистый модуль над подменёнными источниками — без tmux, без
// живой базы. Сценарии: новый idle-ход звенит один раз, первое появление только запоминается,
// не-opencode и сбои молчат.

import { describe, expect, it, vi } from 'vitest';
import { opencodeBellProbe, type OpencodeBellSources } from '../src/opencode-bell.js';
import type { TranscriptResult } from '../src/agent-transcript.js';

const DB = '/home/u/.local/share/opencode/opencode.db';
const SES = 'ses_1';

const found = (over: Partial<TranscriptResult> = {}): TranscriptResult => ({
  ok: true,
  agent: 'opencode',
  files: [DB],
  session: SES,
  complete: true,
  live: true,
  ...over,
});

const sources = (over: Partial<OpencodeBellSources> = {}): Partial<OpencodeBellSources> => ({
  activePane: async () => 's:@0.%1',
  resolve: async () => found(),
  lastIdle: async () => 7,
  ...over,
});

describe('opencodeBellProbe', () => {
  it('первое появление сессии только запоминается и не звонит', async () => {
    const probe = opencodeBellProbe(sources());
    expect(await probe('s', 'opencode')).toBe(false);
  });

  it('новый idle-ход (seq вырос) звенит ровно один раз', async () => {
    let last = 7;
    const probe = opencodeBellProbe(sources({ lastIdle: async () => last }));
    await probe('s', 'opencode'); // запомнили 7
    last = 8;
    expect(await probe('s', 'opencode')).toBe(true);
    expect(await probe('s', 'opencode')).toBe(false);
  });

  it('idle не менялся — молчит; меньший seq (беседа откатилась) запоминается без звонка', async () => {
    let last = 9;
    const probe = opencodeBellProbe(sources({ lastIdle: async () => last }));
    await probe('s', 'opencode'); // запомнили 9
    expect(await probe('s', 'opencode')).toBe(false);
    last = 5;
    expect(await probe('s', 'opencode')).toBe(false);
    last = 6;
    expect(await probe('s', 'opencode')).toBe(true);
  });

  it('не opencode: быстрое «нет» без определителя и базы', async () => {
    const resolve = vi.fn();
    const lastIdle = vi.fn();
    const probe = opencodeBellProbe(sources({ resolve, lastIdle }));
    expect(await probe('s', 'zsh')).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(lastIdle).not.toHaveBeenCalled();
  });

  it('панель не определилась, агент не opencode или нет idle — тихо', async () => {
    expect(await opencodeBellProbe(sources({ activePane: async () => undefined }))('s', 'opencode')).toBe(false);
    expect(await opencodeBellProbe(sources({ resolve: async () => ({ ok: false, reason: 'no-agent', detail: 'x' }) }))('s', 'opencode')).toBe(false);
    expect(await opencodeBellProbe(sources({ resolve: async () => found({ agent: 'codex' as never }) }))('s', 'opencode')).toBe(false);
    expect(await opencodeBellProbe(sources({ lastIdle: async () => undefined }))('s', 'opencode')).toBe(false);
  });

  it('сбой источника не бросает', async () => {
    const probe = opencodeBellProbe(sources({ lastIdle: async () => Promise.reject(new Error('boom')) }));
    await expect(probe('s', 'opencode')).resolves.toBe(false);
  });
});

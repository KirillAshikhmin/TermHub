import type { VoiceHandler } from '../src/voice-service.js';
import type { WorkbenchHandler } from '../src/workbench-request.js';
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { issueCookie, checkCookie, LoginRateLimit } from '../src/auth.js';
import { AgentServer } from '../src/server.js';
import { FileService } from '../src/files.js';
import { PasteStore } from '../src/paste-image.js';
import { hashPassword } from '../src/config.js';
import type { TermhubConfig, DeviceScope } from '../src/config.js';
import type { SessionService } from '../src/sessions.js';
import type { FeedResult } from '../src/session-feed.js';
import type { DetailResult, FeedOptions } from '../src/transcript-feed.js';
import type { AssetReader } from '../src/feed-request.js';
import type { UsageResult } from '../src/transcript-usage.js';
import {
  ASSET_BODY,
  ASSET_BODY_JSON,
  DETAIL_BODY,
  DETAIL_BODY_JSON,
  DETAIL_CURSOR,
  DETAIL_STALE,
  DETAIL_STALE_JSON,
  FEED_CRASH_JSON,
  FEED_PAGE,
  FEED_PAGE_JSON,
  USAGE_PAGE,
  USAGE_PAGE_JSON,
} from './feed-fixture.js';
import type { ActResult, ChatAction, CommandsResult, LiveResult } from '@termhub/protocol/chat';
import {
  ACT_ACTION,
  ACT_BAD_JSON,
  ACT_DONE,
  ACT_DONE_JSON,
  ACT_STALE,
  ACT_STALE_JSON,
  COMMANDS_CRASH_JSON,
  COMMANDS_LIST,
  COMMANDS_LIST_JSON,
  LIVE_CRASH_JSON,
  LIVE_STATE,
  LIVE_STATE_JSON,
} from './chat-fixture.js';
import type { SessionInfo } from '@termhub/protocol';
import { killTmuxServer } from './tmux-socket.js';

const SECRET = 'test-cookie-secret';
const DAY_MS = 24 * 60 * 60 * 1000;

function fixtureConfig(over: Partial<TermhubConfig> = {}): TermhubConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    passwordHash: hashPassword('secret'),
    cookieSecret: SECRET,
    sessionRoots: [],
    tls: null,
    relayUrl: null,
    vapid: { publicKey: 'pub', privateKey: 'priv', subject: 'mailto:termhub@localhost' },
    locale: null,
    ...over,
  };
}

/** Лёгкий стаб SessionService с той же сигнатурой (без tmux). */
function stubSessions(over: Partial<SessionService> = {}): SessionService {
  return {
    list: async () => [] as SessionInfo[],
    create: async (req) => ({ name: req.name }),
    kill: async () => {},
    rename: async () => {},
    dirs: async () => [],
    ...over,
  } as unknown as SessionService;
}

interface Started {
  server: AgentServer;
  base: string;
}

async function start(opts: {
  voice?: VoiceHandler;
  config?: TermhubConfig;
  sessions?: SessionService;
  onShare?: (scope?: DeviceScope) => Promise<{ code: string; expiresAt: number }>;
  push?: { subscribe(sub: unknown): Promise<void>; vapidPublicKey(): string };
  caffeinate?: {
    readonly supported: boolean;
    isActive(): boolean;
    set(on: boolean): void;
    state?(): { active: boolean; supported: boolean; lid?: boolean; lidSupported?: boolean; lidReady?: boolean };
    apply?(req: { active?: unknown; lid?: unknown }): Promise<void>;
  };
  files?: FileService;
  socketName?: string;
  staticDir?: string;
  relayStatus?: () => { connected: boolean; agentId: string; clients: number; caps: string[]; capsAt: number } | null;
  feed?: (session: string, opts: FeedOptions) => Promise<FeedResult>;
  usage?: (session: string) => Promise<UsageResult>;
  pastes?: PasteStore;
  workbench?: WorkbenchHandler;
  live?: (session: string) => Promise<LiveResult>;
  act?: (session: string, action: ChatAction) => Promise<ActResult>;
  detail?: (session: string, cursor: string) => Promise<DetailResult>;
  asset?: AssetReader;
  commands?: (session: string, verify?: boolean) => Promise<CommandsResult>;
}): Promise<Started> {
  const server = new AgentServer({
    config: opts.config ?? fixtureConfig(),
    sessions: opts.sessions ?? stubSessions(),
    onShare: opts.onShare,
    push: opts.push,
    caffeinate: opts.caffeinate,
    files: opts.files,
    socketName: opts.socketName,
    staticDir: opts.staticDir,
    relayStatus: opts.relayStatus,
    feed: opts.feed,
    usage: opts.usage,
    pastes: opts.pastes,
    workbench: opts.workbench,
    live: opts.live,
    voice: opts.voice,
    act: opts.act,
    detail: opts.detail,
    asset: opts.asset,
    commands: opts.commands,
  });
  const port = await server.listen();
  return { server, base: `http://127.0.0.1:${port}` };
}

function authCookie(secret = SECRET): string {
  return `termhub=${issueCookie(secret)}`;
}

describe('auth — issueCookie/checkCookie', () => {
  it('issueCookie возвращает формат <ts>.<hmacHex> и проходит checkCookie', () => {
    const c = issueCookie(SECRET);
    expect(c).toMatch(/^\d+\.[0-9a-f]{64}$/);
    expect(checkCookie(c, SECRET)).toBe(true);
  });

  it('отклоняет undefined, чужой секрет и подделанный hmac', () => {
    const c = issueCookie(SECRET);
    expect(checkCookie(undefined, SECRET)).toBe(false);
    expect(checkCookie(c, 'other-secret')).toBe(false);
    const [ts] = c.split('.');
    expect(checkCookie(`${ts}.${'0'.repeat(64)}`, SECRET)).toBe(false);
  });

  it('отклоняет просроченный ts (старше 30 суток), даже с валидным hmac', () => {
    const oldTs = String(Date.now() - 31 * DAY_MS);
    const mac = crypto.createHmac('sha256', SECRET).update(oldTs).digest('hex');
    expect(checkCookie(`${oldTs}.${mac}`, SECRET)).toBe(false);
    const freshTs = String(Date.now() - 1 * DAY_MS);
    const freshMac = crypto.createHmac('sha256', SECRET).update(freshTs).digest('hex');
    expect(checkCookie(`${freshTs}.${freshMac}`, SECRET)).toBe(true);
  });
});

describe('auth — LoginRateLimit', () => {
  it('пропускает первые 5 неудач, блокирует 6-ю; учитывает только зафиксированные неудачи', () => {
    const rl = new LoginRateLimit();
    for (let i = 0; i < 5; i += 1) {
      expect(rl.allow('1.2.3.4')).toBe(true);
      rl.fail('1.2.3.4');
    }
    expect(rl.allow('1.2.3.4')).toBe(false);
    // другой IP — независимо
    expect(rl.allow('9.9.9.9')).toBe(true);
  });

  it('подметает запись IP из Map, когда её окно неудач опустело (Map не растёт вечно)', () => {
    vi.useFakeTimers();
    try {
      const rl = new LoginRateLimit();
      const failures = (rl as unknown as { failures: Map<string, number[]> }).failures;
      expect(failures.size).toBe(0);
      // Простой allow() без неудач вообще не создаёт запись.
      expect(rl.allow('5.5.5.5')).toBe(true);
      expect(failures.size).toBe(0);
      rl.fail('5.5.5.5');
      expect(failures.size).toBe(1);
      vi.advanceTimersByTime(61 * 1000); // окно неудач — 60 с
      expect(rl.allow('5.5.5.5')).toBe(true);
      expect(failures.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AgentServer — auth/mode/login (стаб SessionService)', () => {
  let s: Started;

  afterEach(async () => {
    await s.server.close();
  });

  it('POST /api/login верный пароль → 200 + cookie termhub HttpOnly/SameSite=Lax', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret' }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('termhub=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Max-Age=2592000');
    expect(setCookie).not.toContain('Secure');
  });

  it('POST /api/login неверный пароль → 401', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.json()).toHaveProperty('error');
  });

  it('POST /api/login → 429 после 5 неудач с одного IP', async () => {
    s = await start({});
    for (let i = 0; i < 5; i += 1) {
      const r = await fetch(`${s.base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(r.status).toBe(401);
    }
    const blocked = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(blocked.status).toBe(429);
  });

  it('POST /api/login с невалидным JSON → 400', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(res.status).toBe(400);
  });

  it('POST /api/login с телом >64KiB → 413 (честный ответ, не сетевой обрыв)', async () => {
    s = await start({});
    const oversized = JSON.stringify({ password: 'x'.repeat(70 * 1024) });
    const res = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    });
    expect(res.status).toBe(413);
    expect((await res.json()) as { error: string }).toHaveProperty('error');
  });

  it('GET /api/mode без auth → {mode:"lan", host}', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/mode`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string; host: string };
    expect(body.mode).toBe('lan');
    expect(body.host).toBe(os.hostname());
  });

  it('GET /api/sessions без cookie → 401', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/sessions`);
    expect(res.status).toBe(401);
  });

  it('GET /api/sessions с cookie → JSON SessionInfo[]', async () => {
    const sample: SessionInfo[] = [
      { name: 'main', path: '/p', command: 'zsh', activityTs: 1, attached: 0, bell: false },
    ];
    s = await start({ sessions: stubSessions({ list: async () => sample }) });
    const res = await fetch(`${s.base}/api/sessions`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(sample);
  });

  it('POST /api/sessions с ошибкой валидации → 422 {error}', async () => {
    s = await start({
      sessions: stubSessions({
        create: async () => {
          throw new Error('Invalid session name');
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ name: '!', root: '/x', dir: 'a', preset: 'zsh' }),
    });
    expect(res.status).toBe(422);
    expect((await res.json() as { error: string }).error).toContain('name');
  });

  it('POST /api/sessions → 200 {ok, session: фактическое имя}; autoName доходит до create', async () => {
    const seen: Array<{ name: string; autoName?: boolean }> = [];
    s = await start({
      sessions: stubSessions({
        create: async (req) => {
          seen.push({ name: req.name, autoName: req.autoName });
          return { name: req.autoName ? req.name + '1' : req.name };
        },
      }),
    });
    const post = (body: Record<string, unknown>) =>
      fetch(`${s.base}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie() },
        body: JSON.stringify(body),
      });
    const auto = await post({ name: 'MyProject', root: '/x', dir: 'a', preset: 'zsh', autoName: true });
    expect(auto.status).toBe(200);
    expect(await auto.json()).toEqual({ ok: true, session: 'MyProject1' });
    // Старый клиент без признака — прежнее поведение: флаг не выставлен, имя как есть.
    const plain = await post({ name: 'MyProject', root: '/x', dir: 'a', preset: 'zsh' });
    expect(await plain.json()).toEqual({ ok: true, session: 'MyProject' });
    expect(seen).toEqual([{ name: 'MyProject', autoName: true }, { name: 'MyProject', autoName: false }]);
  });

  it('POST /api/sessions передаёт createDir только для булевого true', async () => {
    const seen: unknown[] = [];
    s = await start({ sessions: stubSessions({ create: async (req) => {
      seen.push(req.createDir);
      return { name: req.name };
    } }) });
    for (const createDir of [true, 'true', false]) {
      const res = await fetch(`${s.base}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie() },
        body: JSON.stringify({ name: 'new', root: '/x', dir: 'new', preset: 'zsh', createDir }),
      });
      expect(res.status).toBe(200);
    }
    expect(seen).toEqual([true, false, false]);
  });

  it('POST /api/sessions/rename → sessions.rename(from, to), 200', async () => {
    let seen = '';
    s = await start({
      sessions: stubSessions({
        rename: async (from: string, to: string) => {
          seen = `${from}->${to}`;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ from: 'old', to: 'new' }),
    });
    expect(res.status).toBe(200);
    expect(seen).toBe('old->new');
  });

  it.each(['.', '..', 'проект /?#%:$1', 'x'.repeat(80)])('DELETE query preserves the exact name: %s', async (name) => {
    const kill = vi.fn(async () => {});
    s = await start({ sessions: stubSessions({ kill }) });
    const res = await fetch(`${s.base}/api/sessions?name=${encodeURIComponent(name)}`, {
      method: 'DELETE', headers: { cookie: authCookie() },
    });
    expect(res.status).toBe(200);
    expect(kill).toHaveBeenCalledWith(name);
  });

  it('DELETE /api/sessions/:name несуществующей → 404 (tmux exit≠0)', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          const err = new Error("can't find session") as Error & { code: number };
          err.code = 1;
          throw err;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/ghost`, {
      method: 'DELETE',
      headers: { cookie: authCookie() },
    });
    expect(res.status).toBe(404);
  });

  it('DELETE /api/sessions/:name с невалидным именем → 422', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          throw new Error('Invalid session name');
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/bad`, {
      method: 'DELETE',
      headers: { cookie: authCookie() },
    });
    expect(res.status).toBe(422);
  });

  it('DELETE /api/sessions/:name — «session not found» (альтернативная формулировка) → 404', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          const err = new Error('Session not found') as Error & { code: number };
          err.code = 1;
          throw err;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/ghost`, { method: 'DELETE', headers: { cookie: authCookie() } });
    expect(res.status).toBe(404);
  });

  it('DELETE /api/sessions/:name — сбой tmux не «session not found» (напр. ENOENT) → 500, не 404', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          const err = new Error('spawn tmux ENOENT') as Error & { code: string };
          err.code = 'ENOENT';
          throw err;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/ghost`, { method: 'DELETE', headers: { cookie: authCookie() } });
    expect(res.status).toBe(500);
  });

  it('DELETE /api/sessions/:name — «error connecting … No such file» (сервер убит) → 404', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          const err = new Error('error connecting to /tmp/tmux-501/x (No such file or directory)') as Error & {
            code: number;
          };
          err.code = 1;
          throw err;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/ghost`, { method: 'DELETE', headers: { cookie: authCookie() } });
    expect(res.status).toBe(404);
  });

  it('DELETE /api/sessions/:name — «error connecting … Permission denied» → 500, НЕ 404', async () => {
    s = await start({
      sessions: stubSessions({
        kill: async () => {
          const err = new Error('error connecting to /tmp/tmux-0/default (Permission denied)') as Error & {
            code: number;
          };
          err.code = 1;
          throw err;
        },
      }),
    });
    const res = await fetch(`${s.base}/api/sessions/ghost`, { method: 'DELETE', headers: { cookie: authCookie() } });
    expect(res.status).toBe(500);
  });

  it('DELETE /api/sessions/%ZZ (битый percent-encoding) → 400, не 500', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/sessions/%ZZ`, { method: 'DELETE', headers: { cookie: authCookie() } });
    expect(res.status).toBe(400);
  });

  it('GET /api/dirs с cookie → массив корней', async () => {
    s = await start({ sessions: stubSessions({ dirs: async () => [{ root: '/r', dirs: ['a'] }] }) });
    const res = await fetch(`${s.base}/api/dirs`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ root: '/r', dirs: ['a'] }]);
  });

  it('GET /api/caffeinate без контроллера → {active:false, supported:false}', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/caffeinate`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: false, supported: false });
  });

  it('POST /api/caffeinate переключает контроллер и отражает состояние', async () => {
    let on = false;
    const caffeinate = {
      supported: true,
      isActive: () => on,
      set: (v: boolean) => {
        on = v;
      },
    };
    s = await start({ caffeinate });
    const res = await fetch(`${s.base}/api/caffeinate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ active: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: true, supported: true });
    expect(on).toBe(true);
  });

  it('POST /api/caffeinate {lid} включает режим закрытой крышки; тело — полное состояние контроллера', async () => {
    const asked: unknown[] = [];
    let lid = false;
    const caffeinate = {
      supported: true,
      isActive: () => false,
      set: () => {},
      state: () => ({ active: false, supported: true, lidSupported: true, lidReady: true, lid }),
      apply: async (req: { active?: unknown; lid?: unknown }) => {
        asked.push(req);
        if (typeof req.lid === 'boolean') lid = req.lid;
      },
    };
    s = await start({ caffeinate });
    const res = await fetch(`${s.base}/api/caffeinate`, {
      method: 'POST',
      headers: { cookie: authCookie(), origin: s.base, 'content-type': 'application/json' },
      body: JSON.stringify({ lid: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"active":false,"supported":true,"lidSupported":true,"lidReady":true,"lid":true}');
    expect(asked).toEqual([{ lid: true }]);
    const get = await fetch(`${s.base}/api/caffeinate`, { headers: { cookie: authCookie() } });
    expect(await get.text()).toBe('{"active":false,"supported":true,"lidSupported":true,"lidReady":true,"lid":true}');
  });

  it('POST /api/caffeinate без boolean active → 422; без auth → 401', async () => {
    const caffeinate = { supported: true, isActive: () => false, set: () => {} };
    s = await start({ caffeinate });
    const bad = await fetch(`${s.base}/api/caffeinate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ active: 'yes' }),
    });
    expect(bad.status).toBe(422);
    const noauth = await fetch(`${s.base}/api/caffeinate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    expect(noauth.status).toBe(401);
  });

  it('POST /api/caffeinate когда не поддерживается → 503', async () => {
    const caffeinate = { supported: false, isActive: () => false, set: () => {} };
    s = await start({ caffeinate });
    const res = await fetch(`${s.base}/api/caffeinate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ active: true }),
    });
    expect(res.status).toBe(503);
  });

  it('push-маршруты без PushService → 503', async () => {
    s = await start({});
    const key = await fetch(`${s.base}/api/push/vapid-key`);
    expect(key.status).toBe(503);
    const sub = await fetch(`${s.base}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ subscription: {} }),
    });
    expect(sub.status).toBe(503);
  });

  it('push-маршруты с PushService → vapid-key без auth, subscribe под auth', async () => {
    const seen: unknown[] = [];
    s = await start({
      push: {
        vapidPublicKey: () => 'VAPID-PUB',
        subscribe: async (sub) => {
          seen.push(sub);
        },
      },
    });
    const key = await fetch(`${s.base}/api/push/vapid-key`);
    expect(await key.json()).toEqual({ key: 'VAPID-PUB' });
    const sub = await fetch(`${s.base}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ subscription: { endpoint: 'x' } }),
    });
    expect(sub.status).toBe(200);
    expect(seen).toEqual([{ endpoint: 'x' }]);
  });

  it('POST /api/push/subscribe с невалидной подпиской → 400 (ошибка валидации, не 500)', async () => {
    s = await start({
      push: {
        vapidPublicKey: () => 'PUB',
        subscribe: async () => {
          throw new Error('Invalid push subscription: no endpoint');
        },
      },
    });
    const res = await fetch(`${s.base}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify({ subscription: { bad: true } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain('subscription');
  });

  it('HTML приложения отдаётся с CSP и защитными заголовками', async () => {
    s = await start({ staticDir: path.join(os.tmpdir(), `th-nostatic-${process.pid}`) });
    const res = await fetch(`${s.base}/`);
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('страница визуализации получает отдельную sandbox CSP, приложение — прежнюю', async () => {
    s = await start({ staticDir: path.resolve('packages/web/public') });
    const response = await fetch(`${s.base}/visualization.html`);
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    const app = await fetch(`${s.base}/`);
    expect(app.headers.get('content-security-policy')).toContain("script-src 'self' 'wasm-unsafe-eval';");
  });

  it('мутирующий запрос с чужого Origin отвергается (CSRF-заслон поверх SameSite)', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ password: 'secret' }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull(); // cookie не выдана
  });

  it('POST /api/share с НЕВАЛИДНЫМ scope → 422, код НЕ выпускается (fail-closed)', async () => {
    // Раньше невалидное имя сессии молча превращалось в полный доступ владельца:
    // владелец видел в UI «одна сессия, только чтение», а гость получал всё.
    const onShare = vi.fn(async () => ({ code: 'ABCD-EFGH-JKMN-PQRS', expiresAt: 42 }));
    s = await start({ onShare });
    for (const bad of [{ session: '', write: false, files: false }, { session: 'bad\nname' }, { session: 42 }, 'nonsense']) {
      const res = await fetch(`${s.base}/api/share`, {
        method: 'POST',
        headers: { cookie: authCookie(), 'content-type': 'application/json' },
        body: JSON.stringify({ scope: bad }),
      });
      expect(res.status).toBe(422);
    }
    expect(onShare).not.toHaveBeenCalled(); // ни одного кода пейринга не выпущено
  });

  it('POST /api/share с валидным scope передаёт его как есть; без scope → полный доступ', async () => {
    const seen: Array<unknown> = [];
    s = await start({
      onShare: async (scope?: unknown) => {
        seen.push(scope);
        return { code: 'ABCD-EFGH-JKMN-PQRS', expiresAt: 42 };
      },
    });
    const call = (body: unknown): Promise<Response> =>
      fetch(`${s.base}/api/share`, {
        method: 'POST',
        headers: { cookie: authCookie(), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    // Имя с точкой — такие сессии заводит `tm` из имени каталога, их надо уметь шарить.
    expect((await call({ scope: { session: 'v1.1', write: false, files: true } })).status).toBe(200);
    expect((await call({})).status).toBe(200);
    expect(seen[0]).toEqual({ session: 'v1.1', write: false, files: true });
    expect(seen[1]).toBeUndefined(); // scope не передан → осознанный полный доступ
  });

  it('POST /api/share без onShare → 503, с onShare → код', async () => {
    s = await start({});
    const no = await fetch(`${s.base}/api/share`, { method: 'POST', headers: { cookie: authCookie() } });
    expect(no.status).toBe(503);
    await s.server.close();
    s = await start({ onShare: async () => ({ code: 'ABCD-EFGH-JKMN-PQRS', expiresAt: 42 }) });
    const yes = await fetch(`${s.base}/api/share`, { method: 'POST', headers: { cookie: authCookie() } });
    expect(yes.status).toBe(200);
    expect(await yes.json()).toEqual({ code: 'ABCD-EFGH-JKMN-PQRS', expiresAt: 42 });
  });

  it('GET / отдаёт HTML-заглушку когда static пуст', async () => {
    // Явный ПУСТОЙ staticDir: тест не зависит от того, наполнен ли реальный
    // packages/agent/static web-сборкой (общий gitignored каталог).
    const emptyStatic = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-empty-static-'));
    try {
      s = await start({ staticDir: emptyStatic });
      const res = await fetch(`${s.base}/`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(await res.text()).toContain('build the web bundle');
    } finally {
      fs.rmSync(emptyStatic, { recursive: true, force: true });
    }
  });
});

describe('AgentServer — POST /api/paste-image', () => {
  it('картинка из буфера ложится в каталог вставок, ответ — её путь; без cookie — 401', async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-paste-lan-')), 'paste');
    const s = await start({ pastes: new PasteStore({ dir }) });
    try {
      const anon = await fetch(`${s.base}/api/paste-image?type=image/png`, { method: 'POST', body: 'PNG' });
      expect(anon.status).toBe(401);
      const res = await fetch(`${s.base}/api/paste-image?type=image%2Fpng`, {
        method: 'POST',
        headers: { cookie: authCookie() },
        body: 'PNGDATA',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { path: string };
      expect(path.dirname(body.path)).toBe(dir);
      expect(fs.readFileSync(body.path, 'utf8')).toBe('PNGDATA');
      const bad = await fetch(`${s.base}/api/paste-image?type=text%2Fhtml`, {
        method: 'POST',
        headers: { cookie: authCookie() },
        body: 'x',
      });
      expect(bad.status).toBe(400);
      // С именем принимается любой тип; расширение берётся из имени, остальное имя хозяин не видит.
      const file = await fetch(`${s.base}/api/paste-image?type=text%2Fcsv&name=${encodeURIComponent('данные.CSV')}`, {
        method: 'POST',
        headers: { cookie: authCookie() },
        body: 'a,b',
      });
      expect(file.status).toBe(200);
      const saved = ((await file.json()) as { path: string }).path;
      expect(path.dirname(saved)).toBe(dir);
      expect(saved).toMatch(/\.csv$/);
      expect(fs.readFileSync(saved, 'utf8')).toBe('a,b');
      expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    } finally {
      await s.server.close();
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });
});

describe('AgentServer — GET /api/files/image', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4]);

  it('отдаёт картинку из разрешённых каталогов своим типом и с nosniff; остальное — отказ без содержимого', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-image-lan-')));
    const root = path.join(base, 'root');
    const paste = path.join(base, 'paste');
    const outside = path.join(base, 'outside');
    for (const dir of [root, paste, outside]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, 'shot.jpg'), PNG);
    fs.writeFileSync(path.join(paste, 'paste-1.png'), PNG);
    fs.writeFileSync(path.join(outside, 'secret.png'), PNG);
    fs.writeFileSync(path.join(root, 'page.png'), '<html><script>alert(1)</script></html>');
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'link.png'));
    const s = await start({ files: new FileService({ roots: [root], imageDirs: [paste] }) });
    const get = (file: string, cookie = true): Promise<Response> =>
      fetch(`${s.base}/api/files/image?session=demo&path=${encodeURIComponent(file)}`, {
        headers: cookie ? { cookie: authCookie() } : {},
      });
    try {
      expect((await get(path.join(root, 'shot.jpg'), false)).status).toBe(401);

      const ok = await get(path.join(root, 'shot.jpg'));
      expect(ok.status).toBe(200);
      // Тип — по содержимому (под именем .jpg лежит PNG), браузеру запрещено гадать самому.
      expect(ok.headers.get('content-type')).toBe('image/png');
      expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
      expect(ok.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(ok.headers.get('content-length')).toBe(String(PNG.length));
      expect(Buffer.compare(Buffer.from(await ok.arrayBuffer()), PNG)).toBe(0);

      expect((await get(path.join(paste, 'paste-1.png'))).status).toBe(200);

      for (const bad of [
        path.join(outside, 'secret.png'),
        path.join(root, 'link.png'),
        `${root}/../outside/secret.png`,
        path.join(root, 'page.png'),
        path.join(root, 'missing.png'),
        path.join(root, 'page.png', 'x.png'),
        'shot.jpg',
        '',
      ]) {
        const res = await get(bad);
        expect(res.status, bad).toBe(400);
        expect(res.headers.get('content-type'), bad).toMatch(/^application\/json/);
        const body = (await res.json()) as { error: string };
        expect(Object.keys(body), bad).toEqual(['error']);
        // Текст отказа — одно из своих слов: ни системного кода, ни пути в нём нет.
        expect(body.error, bad).toMatch(/^(Image unavailable|Not an image|Not an absolute path|Path outside allowed directories)$/);
      }
    } finally {
      await s.server.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('картинка уходит потоком: чтение файла целиком в память маршрут не зовёт', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-image-stream-')));
    const body = Buffer.concat([PNG, Buffer.alloc(200 * 1024, 5)]);
    fs.writeFileSync(path.join(base, 'big.png'), body);
    class NoWholeRead extends FileService {
      override async readImage(): Promise<never> {
        throw new Error('whole-file read');
      }
    }
    const s = await start({ files: new NoWholeRead({ roots: [base] }) });
    try {
      const res = await fetch(`${s.base}/api/files/image?path=${encodeURIComponent(path.join(base, 'big.png'))}`, {
        headers: { cookie: authCookie() },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe(String(body.length));
      expect(Buffer.compare(Buffer.from(await res.arrayBuffer()), body)).toBe(0);
    } finally {
      await s.server.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('без файлового сервиса — 503', async () => {
    const s = await start({});
    try {
      const res = await fetch(`${s.base}/api/files/image?path=%2Ftmp%2Fa.png`, { headers: { cookie: authCookie() } });
      expect(res.status).toBe(503);
    } finally {
      await s.server.close();
    }
  });
});

describe('AgentServer — POST /api/files/op open-host', () => {
  let s: Started | undefined;
  let root = '';

  afterEach(async () => {
    await s?.server.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('LAN возвращает success от общего dispatcher и текст ошибки opener', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-open-host-http-'));
    fs.writeFileSync(path.join(root, 'file.txt'), 'hello');
    let fail = false;
    const files = new FileService({
      roots: [root],
      opener: async () => {
        if (fail) throw new Error('host application refused');
      },
    });
    const started = await start({ files });
    s = started;
    const post = () =>
      fetch(`${started.base}/api/files/op`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie() },
        body: JSON.stringify({ action: 'open-host', root, path: 'file.txt' }),
      });

    const ok = await post();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({});

    fail = true;
    const refused = await post();
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'host application refused' });
  });
});

describe('AgentServer — TLS (config.tls хранит пути к файлам)', () => {
  it('listen() с несуществующим путём сертификата → reject с понятным сообщением', async () => {
    const server = new AgentServer({
      config: fixtureConfig({ tls: { cert: '/no/such/dir/cert.pem', key: '/no/such/dir/key.pem' } }),
      sessions: stubSessions(),
    });
    await expect(server.listen()).rejects.toThrow('Failed to read TLS certificate: /no/such/dir/cert.pem');
  });
});

describe('AgentServer — WS /ws/term/:name (upgrade)', () => {
  let s: Started;

  afterEach(async () => {
    await s.server.close();
  });

  function wsUrl(base: string, name: string): string {
    return `${base.replace('http', 'ws')}/ws/term/${name}`;
  }

  it('upgrade без cookie отвергается (HTTP 401 до upgrade)', async () => {
    s = await start({});
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(wsUrl(s.base, 'main'));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('соединение не должно было открыться')));
      ws.on('error', () => {
        /* игнорируем — важен код unexpected-response */
      });
    });
    expect(status).toBe(401);
  });

  it('upgrade с чужим Origin отвергается (HTTP 403 до upgrade), даже с валидной cookie', async () => {
    s = await start({});
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(wsUrl(s.base, 'main'), {
        origin: 'http://evil.example',
        headers: { cookie: authCookie() },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('соединение не должно было открыться')));
      ws.on('error', () => {
        /* игнорируем — важен код unexpected-response */
      });
    });
    expect(status).toBe(403);
  });

  it('upgrade с Origin, совпадающим с Host запроса, проходит как обычно', async () => {
    s = await start({});
    const got = new Promise<string>((resolve) => {
      s.server.attachTerminalWs((ws, session) => {
        resolve(session);
        ws.close(1000);
      });
    });
    const ws = new WebSocket(wsUrl(s.base, 'main'), { origin: s.base, headers: { cookie: authCookie() } });
    await new Promise<void>((resolve) => ws.on('close', () => resolve()));
    expect(await got).toBe('main');
  });

  it('с cookie, но без attachTerminalWs → соединение закрывается кодом 1011', async () => {
    s = await start({});
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl(s.base, 'main'), { headers: { cookie: authCookie() } });
      ws.on('close', (c) => resolve(c));
    });
    expect(code).toBe(1011);
  });

  it('с cookie и attachTerminalWs → хендлер получает (ws, decodeURIComponent(name))', async () => {
    s = await start({});
    const got = new Promise<string>((resolve) => {
      s.server.attachTerminalWs((ws, session) => {
        resolve(session);
        ws.close(1000);
      });
    });
    // %2E → «.» — валиден по NAME_RE и всё равно проверяет decodeURIComponent.
    const ws = new WebSocket(wsUrl(s.base, 'my%2Eroom'), { headers: { cookie: authCookie() } });
    await new Promise<void>((resolve) => ws.on('close', () => resolve()));
    expect(await got).toBe('my.room');
  });

  it('upgrade с именем из управляющих символов отвергается (pty не спавнится)', async () => {
    s = await start({});
    const handler = vi.fn();
    s.server.attachTerminalWs(handler);
    // %01 — управляющий символ: реальная сессия так называться не может.
    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl(s.base, 'bad%01name'), { headers: { cookie: authCookie() } });
      ws.on('open', () => resolve(false));
      ws.on('error', () => resolve(true));
      ws.on('close', () => resolve(true));
    });
    expect(rejected).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['a'.repeat(80), '.', '..', 'проект /?#%:$1'])('upgrade принимает буквальное имя через query: %s', async (name) => {
    s = await start({});
    const got = new Promise<string>((resolve) => {
      s.server.attachTerminalWs((ws, session) => { resolve(session); ws.close(1000); });
    });
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws/term?name=${encodeURIComponent(name)}`, { headers: { cookie: authCookie() } });
    await new Promise<void>((resolve, reject) => { ws.on('close', () => resolve()); ws.on('error', reject); });
    expect(await got).toBe(name);
  });

  it('upgrade к существующей сессии с пробелом/точкой в имени проходит (её создал `tm` из каталога)', async () => {
    s = await start({});
    const got = new Promise<string>((resolve) => {
      s.server.attachTerminalWs((ws, name) => {
        resolve(name);
        ws.close(1000);
      });
    });
    // Имя из каталога «my app.v2» — SessionService такое не создаёт, но tmux допускает,
    // а в tmux оно уходит только точным session-target («=имя»), поэтому безопасно.
    const ws = new WebSocket(wsUrl(s.base, encodeURIComponent('my app.v2')), { headers: { cookie: authCookie() } });
    await new Promise<void>((resolve) => ws.on('close', () => resolve()));
    expect(await got).toBe('my app.v2');
  });
});

/** Доступен ли tmux (иначе describe с реальным SessionService пропускается). */
let tmuxAvailable = false;
try {
  execFileSync('tmux', ['-V'], { stdio: 'ignore' });
  tmuxAvailable = true;
} catch {
  tmuxAvailable = false;
}

describe.skipIf(!tmuxAvailable)('AgentServer — реальный SessionService (изолированный tmux)', () => {
  const socketName = `termhub-test-${crypto.randomBytes(4).toString('hex')}`;
  let root: string;
  let started: Started;
  let SessionServiceCtor: typeof import('../src/sessions.js').SessionService;

  beforeAll(async () => {
    SessionServiceCtor = (await import('../src/sessions.js')).SessionService;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-srv-'));
    fs.mkdirSync(path.join(root, 'projectA'));
    const sessions = new SessionServiceCtor({ roots: [root], socketName });
    started = await start({ config: fixtureConfig({ sessionRoots: [root] }), sessions });
  });

  afterAll(async () => {
    await started.server.close();
    try {
      killTmuxServer(socketName);
    } catch {
      // сервер мог не подниматься
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('POST создаёт сессию, GET её видит, DELETE удаляет', async () => {
    const cookie = authCookie();
    const created = await fetch(`${started.base}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'srvmain', root, dir: 'projectA', preset: 'zsh' }),
    });
    expect(created.status).toBe(200);

    const listed = await fetch(`${started.base}/api/sessions`, { headers: { cookie } });
    const sessions = (await listed.json()) as SessionInfo[];
    expect(sessions.map((x) => x.name)).toContain('srvmain');

    const del = await fetch(`${started.base}/api/sessions/srvmain`, { method: 'DELETE', headers: { cookie } });
    expect(del.status).toBe(200);

    const after = await fetch(`${started.base}/api/sessions`, { headers: { cookie } });
    expect(((await after.json()) as SessionInfo[]).map((x) => x.name)).not.toContain('srvmain');
  });

  it('DELETE несуществующей сессии → 404', async () => {
    const del = await fetch(`${started.base}/api/sessions/nope-xyz`, {
      method: 'DELETE',
      headers: { cookie: authCookie() },
    });
    expect(del.status).toBe(404);
  });
});

describe('POST /api/gradle — LAN-роут', () => {
  let s: Started | undefined;
  let root: string;
  let projectDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-gradle-'));
    projectDir = path.join(root, 'proj');
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(projectDir, 'settings.gradle'), "rootProject.name='proj'\n");
  });

  afterEach(async () => {
    await s?.server.close();
    s = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Сессия `proj` живёт в каталоге внутри корня; `outside` — за его пределами. */
  async function startWithSessions(sessions: SessionInfo[], roots: string[] = [root]): Promise<void> {
    s = await start({
      config: fixtureConfig({ sessionRoots: roots }),
      sessions: stubSessions({ list: async () => sessions }),
    });
  }

  function sessionAt(name: string, dir: string): SessionInfo {
    return { name, path: dir, command: 'zsh', activityTs: 1, attached: 0, bell: false, title: '' };
  }

  async function post(body: unknown): Promise<{ status: number; body: { result?: unknown; error?: string } }> {
    const res = await fetch(`${s!.base}/api/gradle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { result?: unknown; error?: string } };
  }

  it('неизвестный action → 400 с текстом ошибки, а не 500', async () => {
    await startWithSessions([sessionAt('proj', projectDir)]);
    const res = await post({ action: 'launch-missiles', session: 'proj' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('launch-missiles');
  });

  it('каталог сессии вне whitelist корней (в том числе через symlink) → отказ', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-outside-'));
    fs.writeFileSync(path.join(elsewhere, 'settings.gradle'), "rootProject.name='evil'\n");
    // Symlink ВНУТРИ корня, указывающий наружу: без realpath проверка «начинается с
    // корня» его пропустила бы, и сборка ушла бы в чужой каталог.
    const link = path.join(root, 'escape');
    fs.symlinkSync(elsewhere, link);
    try {
      await startWithSessions([sessionAt('far', elsewhere), sessionAt('link', link)]);
      const far = await post({ action: 'detect', session: 'far' });
      expect(far.status).toBe(400);
      expect(far.body.error).toBe('Session directory outside allowed roots');
      const viaLink = await post({ action: 'detect', session: 'link' });
      expect(viaLink.status).toBe(400);
      // 400 — общий ответ роута на любую ошибку, поэтому фиксируем ПРИЧИНУ отказа:
      // symlink обязан отвергаться как побег за корни, а не как что-то ещё.
      expect(viaLink.body.error).toBe('Session directory outside allowed roots');
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('detect в корне Gradle-проекта отдаёт маркеры, в обычной папке — null', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    await startWithSessions([sessionAt('proj', projectDir), sessionAt('plain', plain)]);
    const found = await post({ action: 'detect', session: 'proj' });
    expect(found.status).toBe(200);
    expect((found.body.result as { markers: string[] }).markers).toContain('settings.gradle');
    const none = await post({ action: 'detect', session: 'plain' });
    expect(none.status).toBe(200);
    expect(none.body.result).toBeNull();
  });
});

describe.skipIf(!tmuxAvailable)('POST /api/gradle — запуск в подпапке (изолированный tmux)', () => {
  const socketName = `termhub-test-${crypto.randomBytes(4).toString('hex')}`;
  let root: string;
  let projectDir: string;
  let started: Started;
  let buildSession: string;

  beforeAll(async () => {
    buildSession = (await import('../src/gradle.js')).buildSessionName('gproj');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-gradle-run-'));
    projectDir = path.join(root, 'gproj');
    fs.mkdirSync(path.join(projectDir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'settings.gradle'), "include ':app'\n");
    // Wrapper лежит ТОЛЬКО в корне проекта — как в настоящей многомодульной сборке.
    fs.writeFileSync(path.join(projectDir, 'gradlew'), '#!/bin/sh\necho stub-wrapper "$@"\n', { mode: 0o755 });
    const listed: SessionInfo[] = [
      { name: 'gproj', path: projectDir, command: 'zsh', activityTs: 1, attached: 0, bell: false, title: '' },
    ];
    started = await start({
      config: fixtureConfig({ sessionRoots: [root] }),
      sessions: stubSessions({ list: async () => listed }),
      socketName,
    });
  });

  afterAll(async () => {
    await started.server.close();
    try {
      killTmuxServer(socketName);
    } catch {
      // сервер мог не подниматься
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function post(body: unknown): Promise<{ status: number; body: { result?: unknown; error?: string } }> {
    const res = await fetch(`${started.base}/api/gradle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { result?: unknown; error?: string } };
  }

  it('run в подпапке адресует wrapper из КОРНЯ сессии (../gradlew), а не из папки запуска', async () => {
    const res = await post({ action: 'run', session: 'gproj', subdir: 'app', tasks: ['help'], args: [] });
    expect(res.status).toBe(200);
    const state = res.body.result as { phase: string; session: string; command: string };
    expect(state.phase).toBe('running');
    expect(state.session).toBe(buildSession);
    expect(state.command.startsWith('../gradlew ')).toBe(true);
    // Сборочная сессия действительно поднята на изолированном сокете.
    const names = execFileSync('tmux', ['-L', socketName, 'list-sessions', '-F', '#{session_name}'], {
      encoding: 'utf8',
    });
    expect(names).toContain(buildSession);
  }, 20000);

  it('run с subdir вне корня и run с несуществующей subdir называют РАЗНЫЕ причины', async () => {
    const outside = await post({ action: 'run', session: 'gproj', subdir: '../..', tasks: ['help'], args: [] });
    expect(outside.status).toBe(400);
    expect(outside.body.error).toBe('Run directory outside session root');

    // Опечатка в имени подпапки — это не побег за корень: назвав её так, мы отправили
    // бы пользователя искать проблему в правах вместо имени.
    const missing = await post({ action: 'run', session: 'gproj', subdir: 'aap', tasks: ['help'], args: [] });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('Run directory not found');
    expect(missing.body.error).not.toBe(outside.body.error);
  });
});

describe('POST /api/capabilities — объявление возможностей', () => {
  let s: Started | undefined;

  afterEach(async () => {
    await s?.server.close();
    s = undefined;
  });

  async function announce(body: unknown): Promise<{ status: number; caps: unknown }> {
    const res = await fetch(`${s!.base}/api/capabilities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: authCookie() },
      body: JSON.stringify(body),
    });
    return { status: res.status, caps: ((await res.json()) as { caps?: unknown }).caps };
  }

  async function diagCaps(): Promise<{ agent: string[]; negotiated: string[] }> {
    const res = await fetch(`${s!.base}/api/diag`, { headers: { cookie: authCookie() } });
    return ((await res.json()) as { caps: { agent: string[]; negotiated: string[] } }).caps;
  }

  it('на список клиента отвечает списком агента', async () => {
    s = await start({});
    const res = await announce({ caps: ['feed', 'teleport'] });
    expect(res.status).toBe(200);
    expect(res.caps).toContain('feed');
  });

  it('пересечение с последним клиентом видно в /api/diag', async () => {
    s = await start({});
    await announce({ caps: ['feed', 'teleport'] });
    // Членство, а не точный состав AGENT_CAPS: список — данные, он будет расти.
    const caps = await diagCaps();
    expect(caps.agent).toContain('feed');
    expect(caps.negotiated).toContain('feed');
  });

  it('общих имён нет → пустое пересечение, а не ошибка', async () => {
    s = await start({});
    const res = await announce({ caps: ['teleport'] });
    expect(res.status).toBe(200);
    expect((await diagCaps()).negotiated).toEqual([]);
  });

  it('до обмена пересечение в /api/diag пусто', async () => {
    s = await start({});
    expect((await diagCaps()).negotiated).toEqual([]);
  });

  it('тело без caps → свой список и пустое пересечение (клиент не обязан ничего уметь)', async () => {
    s = await start({});
    const res = await announce({});
    expect(res.status).toBe(200);
    expect(res.caps).toContain('feed');
    expect((await diagCaps()).negotiated).toEqual([]);
  });

  it('пересечение с relay-клиентом видно в /api/diag (телефон ходит не по LAN)', async () => {
    s = await start({
      config: fixtureConfig({ relayUrl: 'wss://relay.example.org/relay' }),
      relayStatus: () => ({ connected: true, agentId: 'agent-1', clients: 1, caps: ['feed'], capsAt: 1000 }),
    });
    expect((await diagCaps()).negotiated).toEqual(['feed']);
  });

  it('показан последний объявившийся клиент: свежий LAN-обмен перекрывает прежний relay', async () => {
    s = await start({
      config: fixtureConfig({ relayUrl: 'wss://relay.example.org/relay' }),
      relayStatus: () => ({ connected: true, agentId: 'agent-1', clients: 1, caps: ['feed'], capsAt: 1000 }),
    });
    await announce({ caps: ['teleport'] });
    expect((await diagCaps()).negotiated).toEqual([]);
  });

  it('без cookie — 401, как у остальных /api/*', async () => {
    s = await start({});
    const res = await fetch(`${s.base}/api/capabilities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ caps: ['feed'] }),
    });
    expect(res.status).toBe(401);
  });
});

describe('GET /api/feed — лента сессии по LAN', () => {
  let s: Started | undefined;
  /** Что маршрут передал ленте: имя сессии и опции страницы. */
  let asked: { session: string; opts: FeedOptions }[] = [];

  beforeEach(() => {
    asked = [];
  });

  afterEach(async () => {
    await s?.server.close();
    s = undefined;
  });

  async function startFeed(result: FeedResult = FEED_PAGE): Promise<void> {
    s = await start({
      feed: async (session, opts) => {
        asked.push({ session, opts });
        return result;
      },
    });
  }

  it('asset: metadata locator dispatches to bounded asset reader and still requires authentication', async () => {
    const reads: unknown[][] = [];
    s = await start({ asset: async (...args) => { reads.push(args); return ASSET_BODY; } });
    const endpoint = `${s.base}/api/feed?session=work&asset=77%3A512&index=2&offset=0`;
    const response = await fetch(endpoint, { headers: { cookie: authCookie() } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ASSET_BODY_JSON);
    expect(reads).toEqual([['work', '77:512', 2, 0]]);
    expect((await fetch(endpoint)).status).toBe(401);
    expect(reads).toHaveLength(1);
  });

  it('отдаёт страницу ленты как есть — тем же JSON, что и кадр FeedResult', async () => {
    await startFeed();
    const res = await fetch(`${s!.base}/api/feed?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(FEED_PAGE_JSON);
    expect(asked.map((a) => a.session)).toEqual(['work']);
  });

  it('флаг usage отдаёт расход сессии тем же маршрутом, а ленту при этом не читает', async () => {
    const usageAsked: string[] = [];
    s = await start({
      feed: async (session, opts) => {
        asked.push({ session, opts });
        return FEED_PAGE;
      },
      usage: async (session) => {
        usageAsked.push(session);
        return USAGE_PAGE;
      },
    });
    const res = await fetch(`${s.base}/api/feed?session=work&usage=1`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(USAGE_PAGE_JSON);
    expect(usageAsked).toEqual(['work']);
    expect(asked).toEqual([]);
    // Пустой флаг — это обычная лента.
    const plain = await fetch(`${s.base}/api/feed?session=work&usage=`, { headers: { cookie: authCookie() } });
    expect(await plain.text()).toBe(FEED_PAGE_JSON);
  });

  it('detail=<курсор> отдаёт подробности действия, ленту при этом не читает; пустой detail — обычная лента', async () => {
    const detailAsked: Array<[string, string]> = [];
    s = await start({
      feed: async (session, opts) => {
        asked.push({ session, opts });
        return FEED_PAGE;
      },
      detail: async (session, cursor) => {
        detailAsked.push([session, cursor]);
        return cursor === DETAIL_CURSOR ? DETAIL_BODY : DETAIL_STALE;
      },
    });
    const res = await fetch(`${s.base}/api/feed?session=work&detail=${encodeURIComponent(DETAIL_CURSOR)}`, {
      headers: { cookie: authCookie() },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(DETAIL_BODY_JSON);
    const stale = await fetch(`${s.base}/api/feed?session=work&detail=5:5`, { headers: { cookie: authCookie() } });
    expect(await stale.text()).toBe(DETAIL_STALE_JSON);
    expect(detailAsked).toEqual([
      ['work', DETAIL_CURSOR],
      ['work', '5:5'],
    ]);
    expect(asked).toEqual([]);
    const plain = await fetch(`${s.base}/api/feed?session=work&detail=`, { headers: { cookie: authCookie() } });
    expect(await plain.text()).toBe(FEED_PAGE_JSON);
    // Сорванное чтение подробностей — тот же отказ, что у ленты.
    await s.server.close();
    s = await start({
      detail: async () => {
        throw new Error('transcript vanished');
      },
    });
    const crashed = await fetch(`${s.base}/api/feed?session=work&detail=5:5`, { headers: { cookie: authCookie() } });
    expect(await crashed.text()).toBe(FEED_CRASH_JSON);
  });

  it('курсоры и лимит доезжают из query-строки, а отсутствующие не подставляются', async () => {
    await startFeed();
    await fetch(`${s!.base}/api/feed?session=work&limit=50&before=42:120`, { headers: { cookie: authCookie() } });
    await fetch(`${s!.base}/api/feed?session=work&after=42:9&around=42:7`, { headers: { cookie: authCookie() } });
    expect(asked[0].opts).toEqual({ limit: 50, before: '42:120', after: undefined, around: undefined });
    expect(asked[1].opts).toEqual({ limit: undefined, before: undefined, after: '42:9', around: '42:7' });
  });

  it('отказ ленты доезжает причиной как есть, а не кодом HTTP', async () => {
    await startFeed({ ok: false, reason: 'no-agent', detail: 'pane runs zsh' });
    const res = await fetch(`${s!.base}/api/feed?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":false,"reason":"no-agent","detail":"pane runs zsh"}');
  });

  it('пустые параметры URL §9 равносильны отсутствующим: спрашивается хвост, а не курсор «»', async () => {
    await startFeed();
    const res = await fetch(`${s!.base}/api/feed?session=work&limit=&before=&after=&around=`, {
      headers: { cookie: authCookie() },
    });
    expect(await res.text()).toBe(FEED_PAGE_JSON);
    expect(asked).toEqual([
      { session: 'work', opts: { limit: undefined, before: undefined, after: undefined, around: undefined } },
    ]);
  });

  it('неожиданный сбой чтения отвечает тем же телом, что и через relay, а не 500', async () => {
    s = await start({
      feed: async () => {
        throw new Error('transcript vanished');
      },
    });
    const res = await fetch(`${s.base}/api/feed?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(FEED_CRASH_JSON);
  });

  it('без cookie — 401, как у остальных /api/*, и ленту никто не читает', async () => {
    await startFeed();
    const res = await fetch(`${s!.base}/api/feed?session=work`);
    expect(res.status).toBe(401);
    expect(asked).toEqual([]);
  });
});

describe('GET /api/commands — команды для подсказок по LAN', () => {
  let s: Started | undefined;
  afterEach(async () => {
    await s?.server.close();
    s = undefined;
  });

  it('отдаёт список как есть — тем же JSON, что и кадр CommandsResult; имя сессии доезжает', async () => {
    const asked: string[] = [];
    s = await start({
      commands: async (session) => {
        asked.push(session);
        return COMMANDS_LIST;
      },
    });
    const res = await fetch(`${s.base}/api/commands?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(COMMANDS_LIST_JSON);
    expect(asked).toEqual(['work']);
  });

  it('GET только читает готовый список; сверку с экраном запускает POST — и только со своей страницы', async () => {
    const asked: [string, boolean][] = [];
    s = await start({
      commands: async (session, verify) => {
        asked.push([session, verify === true]);
        return COMMANDS_LIST;
      },
    });
    const headers = { cookie: authCookie(), 'content-type': 'application/json' };
    // Параметр в адресе сверку не включает: GET с чужой страницы клавиш не шлёт никогда.
    await fetch(`${s.base}/api/commands?session=work&verify=1`, { headers });
    await fetch(`${s.base}/api/commands?session=work&verify=true`, { headers });
    expect(asked).toEqual([
      ['work', false],
      ['work', false],
    ]);
    asked.length = 0;
    const body = JSON.stringify({ session: 'work', verify: true });
    const own = await fetch(`${s.base}/api/commands`, { method: 'POST', headers, body });
    expect(own.status).toBe(200);
    expect(await own.text()).toBe(COMMANDS_LIST_JSON);
    expect(asked).toEqual([['work', true]]);
    asked.length = 0;
    const foreign = await fetch(`${s.base}/api/commands`, {
      method: 'POST',
      headers: { ...headers, origin: 'https://evil.example' },
      body,
    });
    expect(foreign.status).toBe(403);
    // Без поля `verify` POST — то же чтение.
    await fetch(`${s.base}/api/commands`, { method: 'POST', headers, body: JSON.stringify({ session: 'work' }) });
    expect(asked).toEqual([['work', false]]);
  });

  it('отказ едет причиной, сорванный вызов — тем же телом, что через relay; без cookie — 401', async () => {
    s = await start({ commands: async () => ({ ok: false, reason: 'no-agent', detail: 'pane runs zsh' }) });
    const res = await fetch(`${s.base}/api/commands?session=work`, { headers: { cookie: authCookie() } });
    expect(await res.text()).toBe('{"ok":false,"reason":"no-agent","detail":"pane runs zsh"}');
    await s.server.close();
    const asked: string[] = [];
    s = await start({
      commands: async (session) => {
        asked.push(session);
        throw new Error('pane vanished');
      },
    });
    const crashed = await fetch(`${s.base}/api/commands?session=work`, { headers: { cookie: authCookie() } });
    expect(await crashed.text()).toBe(COMMANDS_CRASH_JSON);
    asked.length = 0;
    expect((await fetch(`${s.base}/api/commands?session=work`)).status).toBe(401);
    expect(asked).toEqual([]);
  });
});

describe('GET /api/live и POST /api/act — чат по LAN', () => {
  let s: Started | undefined;
  let liveAsked: string[] = [];
  let acted: { session: string; action: ChatAction }[] = [];

  beforeEach(() => {
    liveAsked = [];
    acted = [];
  });

  afterEach(async () => {
    await s?.server.close();
    s = undefined;
  });

  async function startChat(live: LiveResult = LIVE_STATE, done: ActResult = ACT_DONE): Promise<void> {
    s = await start({
      live: async (session) => {
        liveAsked.push(session);
        return live;
      },
      act: async (session, action) => {
        acted.push({ session, action });
        return done;
      },
    });
  }

  function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`${s!.base}/api/act`, {
      method: 'POST',
      headers: { cookie: authCookie(), 'content-type': 'application/json', ...headers },
      body,
    });
  }

  it('act: ключ идемпотентности запроса доезжает до исполнителя', async () => {
    await startChat();
    await post(JSON.stringify({ session: 'work', action: { kind: 'prompt', text: 'привет', key: 'k-lan' } }));
    expect(acted).toEqual([{ session: 'work', action: { kind: 'prompt', text: 'привет', key: 'k-lan' } }]);
  });

  it('live отдаёт состояние экрана как есть — тем же JSON, что и кадр LiveResult', async () => {
    await startChat();
    const res = await fetch(`${s!.base}/api/live?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(LIVE_STATE_JSON);
    expect(liveAsked).toEqual(['work']);
  });

  it('live: отказ едет причиной, а не кодом HTTP; сорванное чтение — тем же телом, что через relay', async () => {
    await startChat({ ok: false, reason: 'no-agent', detail: 'pane runs zsh' });
    const res = await fetch(`${s!.base}/api/live?session=work`, { headers: { cookie: authCookie() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":false,"reason":"no-agent","detail":"pane runs zsh"}');
    await s!.server.close();

    s = await start({
      live: async () => {
        throw new Error('pane vanished');
      },
    });
    const crashed = await fetch(`${s.base}/api/live?session=work`, { headers: { cookie: authCookie() } });
    expect(crashed.status).toBe(200);
    expect(await crashed.text()).toBe(LIVE_CRASH_JSON);
  });

  it('act передаёт действие и отдаёт его итог тем же JSON, что и кадр ActResult', async () => {
    await startChat();
    const res = await post(JSON.stringify({ session: 'work', action: { ...ACT_ACTION, path: '/etc/passwd' } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ACT_DONE_JSON);
    // Лишнее поле до действия не доезжает.
    expect(acted).toEqual([{ session: 'work', action: ACT_ACTION }]);
  });

  it('act: отказ действия доезжает телом', async () => {
    await startChat(LIVE_STATE, ACT_STALE);
    const res = await post(JSON.stringify({ session: 'work', action: ACT_ACTION }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ACT_STALE_JSON);
  });

  it('act с битым телом отвечает отказом, до панели не доходит и агент не роняет', async () => {
    await startChat();
    const bodies = [
      'null',
      '"prompt"',
      '[1,2]',
      '{не json',
      '{}',
      '{"session":"work"}',
      '{"session":"work","action":null}',
      '{"session":"work","action":"interrupt"}',
      '{"session":"work","action":{"kind":"rm -rf"}}',
      '{"session":"work","action":{"kind":"prompt"}}',
      '{"session":"work","action":{"kind":"prompt","text":42}}',
      '{"session":"work","action":{"kind":"answer","stamp":"x","options":[1]}}',
      '{"session":"work","action":{"kind":"mode"}}',
    ];
    for (const body of bodies) {
      const res = await post(body);
      expect(res.status, body).toBe(200);
      expect(await res.text(), body).toBe(ACT_BAD_JSON);
    }
    expect(acted).toEqual([]);
    // Агент жив: следующий запрос обслуживается.
    expect(await (await post(JSON.stringify({ session: 'work', action: { kind: 'interrupt' } }))).text()).toBe(ACT_DONE_JSON);
    expect(acted).toEqual([{ session: 'work', action: { kind: 'interrupt' } }]);
  });

  it('без cookie — 401, с чужим Origin — 403: ни экран не читается, ни клавиши не идут', async () => {
    await startChat();
    expect((await fetch(`${s!.base}/api/live?session=work`)).status).toBe(401);
    const anon = await fetch(`${s!.base}/api/act`, { method: 'POST', body: '{}' });
    expect(anon.status).toBe(401);
    const foreign = await post(JSON.stringify({ session: 'work', action: ACT_ACTION }), { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    expect(liveAsked).toEqual([]);
    expect(acted).toEqual([]);
  });
});


describe('POST /api/workbench', () => {
  let current: Started | undefined;
  afterEach(async () => { await current?.server.close(); current = undefined; });
  it('requires authentication and origin before invoking service', async () => {
    const handler = vi.fn(async () => ({ ok: true as const, action: 'list' as const, projects: [], tasks: [], workspaces: [] }));
    current = await start({ workbench: handler });
    const url = current.base + '/api/workbench';
    expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { cookie: authCookie(), origin: 'https://untrusted.invalid' }, body: '{}' })).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    const result = await fetch(url, { method: 'POST', headers: { cookie: authCookie(), 'content-type': 'application/json' }, body: '{"action":"list"}' });
    expect(await result.json()).toEqual({ ok: true, action: 'list', projects: [], tasks: [], workspaces: [] });
    expect(handler).toHaveBeenCalledWith({ action: 'list' });
  });
  it('accepts all 256 long names for automatic layout while retaining the manual request size limit', async () => {
    const handler = vi.fn(async () => ({ ok:true as const, action:'autosave-layout' as const }));
    current = await start({ workbench: handler });
    const order = Array.from({length:256},(_,i)=>'д'.repeat(160)+i);
    const send = (action: string) => fetch(current!.base + '/api/workbench', {method:'POST', headers:{cookie:authCookie()}, body:JSON.stringify({action,order})});
    expect((await send('autosave-layout')).status).toBe(200);
    expect((await send('workspace-save')).status).toBe(413);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it('returns unavailable with no service and catches service failures', async () => {
    current = await start({});
    const result = await fetch(current.base + '/api/workbench', { method: 'POST', headers: { cookie: authCookie() }, body: '{}' });
    expect(await result.json()).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});


describe('native voice LAN route', () => {
  it('requires authentication, bounds requests and preserves provider failures', async () => {
    const voice = { handle: vi.fn(async () => ({ ok: false as const, reason: 'login-expired' as const })), cancelOwner: vi.fn(), close: vi.fn() };
    const { server, base } = await start({ voice });
    const body = JSON.stringify({ session: 'chat', agent: 'claude', op: 'check' });
    try {
      expect((await fetch(`${base}/api/voice`, { method: 'POST', body })).status).toBe(401);
      expect(voice.handle).not.toHaveBeenCalled();
      const headers = { Cookie: authCookie(), 'Content-Type': 'application/json' };
      const res = await fetch(`${base}/api/voice`, { method: 'POST', headers, body });
      expect(await res.json()).toEqual({ ok: false, reason: 'login-expired' });
      expect(voice.handle).toHaveBeenCalledOnce();
      expect((await fetch(`${base}/api/voice`, { method: 'POST', headers, body: JSON.stringify({ data: 'x'.repeat(21000) }) })).status).toBe(413);
      expect(voice.handle).toHaveBeenCalledOnce();
    } finally { await server.close(); }
    expect(voice.close).toHaveBeenCalledOnce();
  });
});

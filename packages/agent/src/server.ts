import { VOICE_REQUEST_BYTES } from '@termhub/protocol/voice';
import { createVoiceService, type VoiceHandler } from './voice-service.js';
import { AUTOSAVE_LAYOUT_BYTES, type WorkbenchHandler } from './workbench-request.js';
// HTTP/WS-сервер агента: REST под cookie-auth, раздача web-статики и upgrade
// терминальных WS. Только node:http(s) + ws — без веб-фреймворков.

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate, createHash } from 'node:crypto';
import { VISUALIZATION_CSP } from '@termhub/protocol/visualization';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { pipeline, type Duplex } from 'node:stream';
import type { TermhubConfig } from './config.js';
import { describeDial, readRelayDial } from './relay-dial.js';
import { verifyPassword, loadAuthorized, saveAuthorized, parseScope, VERSION } from './config.js';
import type { DeviceScope } from './config.js';
import type { SessionService, SessionPreset } from './sessions.js';
import { isExistingSessionName } from './sessions.js';
import { runFileOp } from './files.js';
import type { FileService } from './files.js';
import { runRepoAction } from './vcs.js';
import type { VcsService } from './vcs.js';
import { runGradleAction } from './gradle-action.js';
import { issueCookie, checkCookie, LoginRateLimit } from './auth.js';
import { sessionAsset, sessionDetail, sessionFeed, sessionUsage } from './session-feed.js';
import { sessionCommands } from './agent-commands.js';
import type { UsageReader } from './transcript-usage.js';
import { feedPage, type AssetReader, type DetailReader, type FeedReader } from './feed-request.js';
import { sessionAct, sessionLive } from './agent-live.js';
import {
  actPage,
  commandsPage,
  livePage,
  type ActRunner,
  type CommandsReader,
  type LiveReader,
} from './chat-request.js';
import { PasteStore } from './paste-image.js';
import { AGENT_CAPS, intersect, parseCaps } from '@termhub/protocol';

/** Сервис веб-push (реализация — Task 9). */
export interface PushService {
  subscribe(sub: unknown): Promise<void>;
  vapidPublicKey(): string;
}

/** Управление системным сном (caffeinate). */
export interface CaffeinateController {
  readonly supported: boolean;
  isActive(): boolean;
  set(on: boolean): void;
  /** Полное состояние, включая режим закрытой крышки (см. Caffeinate.state). */
  state?(): { active: boolean; supported: boolean; lid?: boolean; lidSupported?: boolean; lidReady?: boolean };
  /** Запрос интерфейса `{active?, lid?}` (см. Caffeinate.apply). */
  apply?(req: { active?: unknown; lid?: unknown }): Promise<void>;
}

const COOKIE_NAME = 'termhub';
/** Max-Age cookie в секундах (30 суток). */
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
/** Лимит тела запроса: 64 KiB. */
const BODY_LIMIT = 64 * 1024;

/** Заголовки для ОТДАЧИ ПОЛЬЗОВАТЕЛЬСКИХ файлов: их содержимое подконтрольно тому, что
 *  выполняется в сессии, поэтому браузер не должен трактовать их как документ на нашем
 *  origin. `attachment` + `nosniff` превращают .svg/.html из stored XSS в скачивание. */
const DOWNLOAD_HEADERS: Record<string, string> = {
  'Content-Disposition': 'attachment',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

/** Защитные заголовки страницы приложения. CSP разрешает только свой origin; `data:`
 *  нужен для превью картинок (files.ts отдаёт их как data:-URI), `blob:` — для скачивания
 *  через relay. Внешних источников у PWA нет вовсе, поэтому список закрытый. */
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; " +
    "style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss:; " +
    "font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(self), camera=()',
};

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const NO_CACHE = 'no-cache';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const PLACEHOLDER_HTML =
  '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>TermHub</title></head>' +
  '<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">' +
  '<h1>TermHub: build the web bundle</h1>' +
  '<p>The web interface has not been built yet.</p></body></html>';

/** Тело запроса превысило лимит. */
class PayloadTooLargeError extends Error {}
/** Тело запроса не является валидным JSON-объектом. */
class BadJsonError extends Error {}

/** Читает тело запроса с ограничением размера; при превышении лимита отвечает
 *  413 в сокет ДО его разрушения (иначе клиент видит сетевой обрыв, а не 413). */
function readBody(req: IncomingMessage, res: ServerResponse, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
        res.end(JSON.stringify({ error: 'request body too large' }));
        req.destroy();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!tooLarge) reject(err);
    });
  });
}


/** Разбирает заголовок Cookie в карту имя→значение. */
function parseCookies(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return map;
}

/** Состояние своего relay для /api/diag. */
export interface LocalRelayStatus {
  port: number;
  tls: boolean;
  /** Жив ли процесс relay. */
  running: boolean;
  /** Зарегистрирован ли на нём агент. */
  connected: boolean;
  clients: number;
}

/** HTTP/WS-сервер агента. */
export class AgentServer {
  private readonly localRelay?: () => LocalRelayStatus;
  private readonly config: TermhubConfig;
  private readonly sessions: SessionService;
  private readonly files?: FileService;
  private readonly pastes: PasteStore;
  private readonly vcs?: VcsService;
  private readonly onShare?: (scope?: DeviceScope) => Promise<{ code: string; expiresAt: number }>;
  private readonly relayStatus?: () => {
    connected: boolean;
    agentId: string;
    clients: number;
    caps: string[];
    capsAt: number;
  } | null;
  private readonly push?: PushService;
  private readonly caffeinate?: CaffeinateController;
  /** Сокет tmux рабочих сессий: нужен экшенам Gradle (сборочная сессия — там же). */
  private readonly socketName?: string;
  private readonly rateLimit = new LoginRateLimit();
  /** Лента сессии: имя сессии → страница беседы её агента. Тот же вызов делает relay,
   *  поэтому ответ обоих транспортов — один и тот же объект. */
  private readonly feed: FeedReader;
  private readonly usage: UsageReader;
  /** Чат: экран агента в сессии и действия в ней. Те же вызовы делает relay. */
  private readonly live: LiveReader;
  private readonly voice: VoiceHandler;
  private readonly workbench?: WorkbenchHandler;
  private readonly act: ActRunner;
  private readonly detail: DetailReader;
  private readonly asset: AssetReader;
  private readonly commands: CommandsReader;
  /** Пересечение возможностей с последним клиентом, объявившимся по LAN (ADR 0018),
   *  и время обмена. Relay ведёт такой же счёт у себя (RelayLink.status), диагностика
   *  показывает более поздний: клиент бывает и по LAN, и через relay, а знать нужно
   *  последнего — молчаливая надстройка и сломанная выглядят одинаково. */
  private lanCaps: string[] = [];
  private lanCapsAt = 0;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly staticDir: string;
  private server?: Server;
  /** Второй вход — обычный HTTP только на 127.0.0.1 (`localHttpPort`). */
  private loopback?: Server;
  private termHandler?: (ws: WebSocket, session: string) => void;

  constructor(opts: {
    config: TermhubConfig;
    sessions: SessionService;
    files?: FileService;
    vcs?: VcsService;
    onShare?: (scope?: DeviceScope) => Promise<{ code: string; expiresAt: number }>;
    relayStatus?: () => { connected: boolean; agentId: string; clients: number; caps: string[]; capsAt: number } | null;
    /** Свой relay на этой машине (local-relay.ts): состояние для диагностики. */
    localRelay?: () => LocalRelayStatus;
    push?: PushService;
    caffeinate?: CaffeinateController;
    /** Сокет tmux рабочих сессий (в проде — config.TMUX_SOCKET). */
    socketName?: string;
    /** Каталог web-статики; по умолчанию packages/agent/static (для тестов — переопределяемый). */
    staticDir?: string;
    /** Инжектируется в тестах; по умолчанию — настоящая лента на сокете рабочих сессий. */
    feed?: FeedReader;
    usage?: UsageReader;
    /** Чат; по умолчанию — настоящая панель на сокете рабочих сессий. */
    live?: LiveReader;
    voice?: VoiceHandler;
    workbench?: WorkbenchHandler;
    act?: ActRunner;
    detail?: DetailReader;
    asset?: AssetReader;
    commands?: CommandsReader;
    /** Приём картинок из буфера клиента; по умолчанию — каталог `~/.termhub/paste`. */
    pastes?: PasteStore;
  }) {
    this.config = opts.config;
    this.pastes = opts.pastes ?? new PasteStore();
    this.sessions = opts.sessions;
    this.workbench = opts.workbench;
    this.files = opts.files;
    this.vcs = opts.vcs;
    this.onShare = opts.onShare;
    this.relayStatus = opts.relayStatus;
    this.localRelay = opts.localRelay;
    this.push = opts.push;
    this.caffeinate = opts.caffeinate;
    this.socketName = opts.socketName;
    this.voice = opts.voice ?? createVoiceService(this.socketName);
    this.staticDir = opts.staticDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static');
    // Сокет передаём явно: по умолчанию лента (как resolve и SessionService) его не
    // подставляет и ушла бы на сокет tmux по умолчанию, где рабочих сессий нет.
    this.feed = opts.feed ?? ((session, o) => sessionFeed(session, o, { socketName: this.socketName }));
    this.usage = opts.usage ?? ((session) => sessionUsage(session, { socketName: this.socketName }));
    this.live = opts.live ?? ((session) => sessionLive(session, { socketName: this.socketName }));
    this.act = opts.act ?? ((session, action) => sessionAct(session, action, { socketName: this.socketName }));
    this.detail =
      opts.detail ?? ((session, cursor) => sessionDetail(session, cursor, { socketName: this.socketName }));
    this.asset = opts.asset ?? ((session, cursor, index, offset) => sessionAsset(session, cursor, index, offset, { socketName: this.socketName }));
    this.commands =
      opts.commands ?? ((session, verify) => sessionCommands(session, { socketName: this.socketName }, { verify }));
  }

  /** Регистрирует обработчик терминальных WS (Task 6). */
  attachTerminalWs(handler: (ws: WebSocket, session: string) => void): void {
    this.termHandler = handler;
  }

  /** Поднимает сервер (https при заданном TLS) и возвращает фактический порт. */
  async listen(): Promise<number> {
    const server = this.config.tls
      ? https.createServer(this.tlsOptions(this.config.tls), (req, res) => this.dispatch(req, res))
      : http.createServer((req, res) => this.dispatch(req, res));
    server.requestTimeout = 30_000;
    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.config.port, this.config.host, resolve));
    await this.listenLoopback();
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : this.config.port;
  }

  /** Порт второго входа (обычный HTTP на 127.0.0.1) или undefined, если он не поднят. */
  loopbackPort(): number | undefined {
    const addr = this.loopback?.address();
    return typeof addr === 'object' && addr ? addr.port : undefined;
  }

  /** Обычный HTTP только на loopback: `http://localhost` браузеры считают защищённым
   *  контекстом, так что локально приложение работает полностью и без сертификата.
   *  Наружу этот вход не смотрит никогда — адрес привязки не настраивается. Занятый порт
   *  агента не роняет: основной вход важнее. */
  private async listenLoopback(): Promise<void> {
    const port = this.config.localHttpPort;
    if (port === undefined || port === null) return;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.warn(`[config] localHttpPort "${String(port)}" is not a port, ignored`);
      return;
    }
    const server = http.createServer((req, res) => this.dispatch(req, res));
    server.requestTimeout = 30_000;
    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      this.loopback = server;
    } catch (err) {
      console.warn(`[server] local http port ${port} is unavailable: ${(err as Error).message}`);
    }
  }

  /** Основной сертификат плюс дополнительные (`tlsExtra`), выбираемые по имени из
   *  запроса: так `https://localhost` получает свой сертификат, а внешнее имя — прежний. */
  private tlsOptions(main: { cert: string; key: string }): https.ServerOptions {
    const base = this.readTls(main);
    const extra = (this.config.tlsExtra ?? []).map((entry) => {
      const pem = this.readTls(entry);
      return { x509: new X509Certificate(pem.cert), context: tls.createSecureContext(pem) };
    });
    if (extra.length === 0) return base;
    const own = new X509Certificate(base.cert);
    const ownKey = own.publicKey.asymmetricKeyType;
    for (const e of extra) {
      // При разных типах ключа сервер в TLS 1.3 отдаёт основной сертификат на любое имя.
      if (e.x509.publicKey.asymmetricKeyType !== ownKey) {
        console.warn(`[config] tlsExtra certificate "${e.x509.subject}" has a different key type than the main one and will not be served; rerun: termhub local-cert`);
      }
    }
    return {
      ...base,
      SNICallback: (name, done) => {
        // Основной сертификат старше: дополнительный берётся, только если основной
        // это имя не покрывает. Без совпадений — основной (undefined).
        if (own.checkHost(name) !== undefined) return done(null, undefined);
        done(null, extra.find((e) => e.x509.checkHost(name) !== undefined)?.context);
      },
    };
  }

  /** config.tls хранит пути к файлам сертификата/ключа — читает их содержимое. */
  private readTls(tls: { cert: string; key: string }): { cert: Buffer; key: Buffer } {
    return { cert: this.readTlsFile(tls.cert), key: this.readTlsFile(tls.key) };
  }

  private readTlsFile(file: string): Buffer {
    try {
      return fs.readFileSync(file);
    } catch {
      throw new Error(`Failed to read TLS certificate: ${file}`);
    }
  }

  async close(): Promise<void> {
    this.voice.close();
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    if (!this.server) return;
    // Keep-alive HTTP-сокеты браузера иначе держали бы server.close() открытым до
    // своего таймаута; закрываем простаивающие сразу (WS уже terminate()-нуты выше).
    this.server.closeIdleConnections();
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
    const loopback = this.loopback;
    if (loopback) {
      this.loopback = undefined;
      loopback.closeIdleConnections();
      await new Promise<void>((resolve) => loopback.close(() => resolve()));
    }
  }

  /** Точка входа запроса: маршрутизация с честными кодами ошибок. */
  private dispatch(req: IncomingMessage, res: ServerResponse): void {
    this.route(req, res).catch((err) => {
      // PayloadTooLargeError уже отвечает в readBody() до этой точки (res.writableEnded).
      if (res.writableEnded || res.headersSent) return;
      if (err instanceof BadJsonError) this.sendJson(res, 400, { error: 'invalid JSON' });
      else this.sendJson(res, 500, { error: 'internal error' });
    });
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET') return this.sendJson(res, 405, { error: 'method not allowed' });
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        return this.sendJson(res, 400, { error: 'invalid path' });
      }
      return this.serveStatic(res, decoded);
    }

    // CSRF: SameSite=Lax не покрывает всё (например «простые» POST из чужой вкладки при
    // мягких настройках браузера), поэтому для мутирующих методов дополнительно требуем
    // совпадения Origin с Host. CLI-клиенты Origin не шлют — их originAllowed пропускает.
    if (method !== 'GET' && method !== 'HEAD' && !this.originAllowed(req)) {
      return this.sendJson(res, 403, { error: 'cross-origin request rejected' });
    }

    // Публичные маршруты (без cookie-auth).
    if (method === 'POST' && pathname === '/api/login') return this.login(req, res);
    if (method === 'GET' && pathname === '/api/mode')
      return this.sendJson(res, 200, { mode: 'lan', host: os.hostname() });
    if (method === 'GET' && pathname === '/api/push/vapid-key') {
      if (!this.push) return this.sendJson(res, 503, { error: 'push not configured' });
      return this.sendJson(res, 200, { key: this.push.vapidPublicKey() });
    }

    // Ниже — только под cookie-auth.
    if (!this.authed(req)) return this.sendJson(res, 401, { error: 'authorization required' });

    if (method === 'GET' && pathname === '/api/sessions')
      return this.sendJson(res, 200, await this.sessions.list());
    if (method === 'POST' && pathname === '/api/sessions') return this.createSession(req, res);
    if (method === 'POST' && pathname === '/api/sessions/rename') return this.renameSession(req, res);
    if (method === 'DELETE' && pathname === '/api/sessions' && url.searchParams.has('name'))
      return this.killSession(res, url.searchParams.get('name')!);
    if (method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
      let name: string;
      try {
        name = decodeURIComponent(pathname.slice('/api/sessions/'.length));
      } catch {
        return this.sendJson(res, 400, { error: 'invalid path' });
      }
      return this.killSession(res, name);
    }
    if (method === 'GET' && pathname === '/api/dirs') return this.sendJson(res, 200, await this.sessions.dirs());
    if (method === 'GET' && pathname === '/api/diag') return this.diag(res);
    if (method === 'POST' && pathname === '/api/capabilities') return this.capabilities(req, res);
    if (method === 'GET' && pathname === '/api/feed') return this.feedApi(res, url);
    if (method === 'GET' && pathname === '/api/live') return this.liveApi(res, url);
    if (method === 'POST' && pathname === '/api/voice') {
      const body = await this.readJson(req, res, VOICE_REQUEST_BYTES);
      const owner = createHash('sha256').update(req.headers.cookie ?? '').digest('hex');
      return this.sendJson(res, 200, await this.voice.handle(owner, body));
    }
    if (method === 'POST' && pathname === '/api/workbench') {
      const body = await this.readJson(req, res, AUTOSAVE_LAYOUT_BYTES);
      let result;
      try { result = this.workbench ? await this.workbench(body) : { ok: false, reason: 'unavailable', detail: 'Workbench unavailable' }; }
      catch { result = { ok: false, reason: 'storage', detail: 'Workbench operation failed' }; }
      return this.sendJson(res, 200, result);
    }
    if (method === 'POST' && pathname === '/api/act') return this.actApi(req, res);
    if (method === 'GET' && pathname === '/api/commands') return this.commandsApi(res, url);
    if (method === 'POST' && pathname === '/api/commands') return this.commandsVerifyApi(req, res);
    if (method === 'GET' && pathname === '/api/files/list') return this.filesList(res, url);
    if (method === 'GET' && pathname === '/api/files/read') return this.fileRead(res, url);
    if (method === 'GET' && pathname === '/api/files/stat') return this.fileStatHttp(res, url);
    if (method === 'GET' && pathname === '/api/files/download') return this.fileDownload(req, res, url);
    if (method === 'GET' && pathname === '/api/files/image') return this.fileImage(res, url);
    if (method === 'POST' && pathname === '/api/repo') return this.repoApi(req, res);
    if (method === 'POST' && pathname === '/api/files/op') return this.filesOp(req, res);
    if (method === 'POST' && pathname === '/api/gradle') return this.gradleApi(req, res);
    if (method === 'POST' && pathname === '/api/files/upload') return this.fileUpload(req, res, url);
    if (method === 'POST' && pathname === '/api/paste-image') return this.pasteImage(req, res, url);
    if (method === 'POST' && pathname === '/api/push/subscribe') return this.pushSubscribe(req, res);
    if (method === 'GET' && pathname === '/api/devices') {
      const list = loadAuthorized().map((d) => ({ name: d.name, fingerprint: d.fingerprint, addedAt: d.addedAt }));
      return this.sendJson(res, 200, list);
    }
    if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
      let fingerprint: string;
      try {
        fingerprint = decodeURIComponent(pathname.slice('/api/devices/'.length));
      } catch {
        return this.sendJson(res, 400, { error: 'invalid path' });
      }
      return this.removeDevice(res, fingerprint);
    }
    if (method === 'POST' && pathname === '/api/share') {
      if (!this.onShare) return this.sendJson(res, 503, { error: 'relay not configured' });
      const body = await this.readJson(req, res);
      const scope = parseScope(body.scope);
      // Невалидный scope не понижаем до полного доступа — отказываем (fail-closed).
      if (scope === 'invalid') return this.sendJson(res, 422, { error: 'invalid scope' });
      return this.sendJson(res, 200, await this.onShare(scope === 'full' ? undefined : scope));
    }
    if (method === 'GET' && pathname === '/api/caffeinate') return this.sendJson(res, 200, this.caffeinateState());
    if (method === 'POST' && pathname === '/api/caffeinate') return this.setCaffeinate(req, res);

    return this.sendJson(res, 404, { error: 'not found' });
  }

  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (!this.rateLimit.allow(ip)) return this.sendJson(res, 429, { error: 'too many login attempts' });
    const body = await this.readJson(req, res);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!verifyPassword(password, this.config.passwordHash)) {
      this.rateLimit.fail(ip);
      return this.sendJson(res, 401, { error: 'invalid password' });
    }
    res.setHeader('Set-Cookie', this.cookieHeader(req));
    this.sendJson(res, 200, { ok: true });
  }

  private cookieHeader(req: IncomingMessage): string {
    const attrs = ['HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${COOKIE_MAX_AGE}`];
    // Secure — по соединению, а не по конфигу: на HTTP-входе loopback такую куку
    // Safari не сохранил бы вовсе, и вход по паролю там не работал бы.
    if ((req.socket as { encrypted?: boolean }).encrypted) attrs.push('Secure');
    return `${COOKIE_NAME}=${issueCookie(this.config.cookieSecret)}; ${attrs.join('; ')}`;
  }

  private async createSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    try {
      const created = await this.sessions.create({
        name: String(body.name ?? ''),
        root: String(body.root ?? ''),
        dir: String(body.dir ?? ''),
        preset: body.preset as SessionPreset,
        // Признак «имя не вводили» — только булев true; старый клиент его не шлёт.
        autoName: body.autoName === true,
        createDir: body.createDir === true,
        agentEvents: body.agentEvents === true,
      });
      // Фактическое имя: с autoName оно может отличаться от запрошенного (MyProject1).
      this.sendJson(res, 200, { ok: true, session: created.name });
    } catch (err) {
      this.sendJson(res, 422, { error: (err as Error).message });
    }
  }

  private async renameSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    try {
      await this.sessions.rename(String(body.from ?? ''), String(body.to ?? ''));
      this.sendJson(res, 200, { ok: true });
    } catch (err) {
      this.sendJson(res, 422, { error: (err as Error).message });
    }
  }

  private async repoApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.vcs) return this.sendJson(res, 503, { error: 'repository unavailable' });
    const body = await this.readJson(req, res);
    try {
      const result = await runRepoAction(this.vcs, body);
      this.sendJson(res, 200, { result });
    } catch (err) {
      this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /** Вкладка Gradle в LAN. Обработчик — общий с relay (gradle-action.ts): неизвестный
   *  экшен, выход за корни и нехватка прав приходят оттуда ошибкой → 400. */
  private async gradleApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    try {
      const result = await runGradleAction(
        { sessions: this.sessions, roots: this.config.sessionRoots, socketName: this.socketName },
        body,
      );
      this.sendJson(res, 200, { result });
    } catch (err) {
      this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /** Объявление возможностей (ADR 0018): клиент присылает свой список, агент отвечает
   *  своим, дальше обе стороны работают по пересечению. Агент, который этого маршрута
   *  не знает, отвечает 404 — для клиента это то же самое, что «возможностей нет».
   *  Список — данные: новое имя добавляется в AGENT_CAPS, разбор не меняется. */
  private async capabilities(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    this.lanCaps = intersect(AGENT_CAPS, parseCaps(body.caps));
    this.lanCapsAt = Date.now();
    this.sendJson(res, 200, { caps: AGENT_CAPS });
  }

  /** Лента сессии по LAN. Тело — ответ ленты как есть: тот же объект уходит кадром
   *  FeedResult через relay, поэтому JSON обоих путей совпадает побайтово. Отказ —
   *  не код HTTP, а `ok:false` с причиной: причины ленты клиент разбирает одинаково
   *  на обоих транспортах, а маршрут отработал в любом случае. Неожиданный сбой чтения
   *  (и пустые параметры URL §9) разбирает общий feed-request — тем же телом, что у
   *  relay, а не 500. Лента только читает — адресация по имени сессии, ни записи, ни
   *  произвольного пути через неё нет. */
  private async feedApi(res: ServerResponse, url: URL): Promise<void> {
    const q = url.searchParams;
    const result = await feedPage(
      this.feed,
      {
        session: q.get('session'),
        limit: q.get('limit'),
        before: q.get('before'),
        after: q.get('after'),
        around: q.get('around'),
        usage: q.get('usage'),
        detail: q.get('detail'),
        asset: q.get('asset'),
        index: q.get('index'),
        offset: q.get('offset') ?? undefined,
      },
      this.usage,
      this.detail,
      this.asset,
    );
    return this.sendJson(res, 200, result);
  }

  /** Экран агента в сессии по LAN. Тело — как у ленты: тот же объект уходит кадром
   *  LiveResult через relay, отказ едет полем `ok:false`, а не кодом HTTP. */
  private async liveApi(res: ServerResponse, url: URL): Promise<void> {
    return this.sendJson(res, 200, await livePage(this.live, { session: url.searchParams.get('session') }));
  }

  /** Команды агента сессии по LAN: то же тело, что кадр CommandsResult через relay. GET
   *  только читает готовый список (профиль, диск, кэш сверки): проверки Origin у GET нет,
   *  и клавиши по нему в панель не идут. */
  private async commandsApi(res: ServerResponse, url: URL): Promise<void> {
    return this.sendJson(res, 200, await commandsPage(this.commands, { session: url.searchParams.get('session') }));
  }

  /** Тот же список со сверкой по экрану агента: `{session, verify: true}`. Сверка нажимает
   *  клавиши, поэтому идёт POST-запросом — он проходит проверку Origin выше. */
  private async commandsVerifyApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await this.readJson(req, res);
    } catch (err) {
      if (!(err instanceof BadJsonError)) throw err;
      body = {};
    }
    return this.sendJson(res, 200, await commandsPage(this.commands, { session: body.session, verify: body.verify }));
  }

  /** Действие чата по LAN: `{session, action}`. Тело, которое не разобрать (не JSON, не
   *  объект, `null`), — не 400, а тот же отказ, каким relay отвечает на битый кадр. */
  private async actApi(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await this.readJson(req, res);
    } catch (err) {
      if (!(err instanceof BadJsonError)) throw err;
      body = {};
    }
    return this.sendJson(res, 200, await actPage(this.act, body));
  }

  /** Диагностика: версия, аптайм, сессии, статус связи с relay, корни. */
  private async diag(res: ServerResponse): Promise<void> {
    const sessions = await this.sessions.list().catch(() => []);
    const rs = this.relayStatus?.();
    this.sendJson(res, 200, {
      version: VERSION,
      host: os.hostname(),
      uptimeMs: Math.round(process.uptime() * 1000),
      port: this.config.port,
      tls: !!this.config.tls,
      roots: this.config.sessionRoots,
      sessions: sessions.length,
      caps: { agent: AGENT_CAPS, negotiated: rs && rs.capsAt > this.lanCapsAt ? rs.caps : this.lanCaps },
      localRelay: this.localRelay?.(),
      relay: this.config.relayUrl
        ? {
            configured: true,
            url: this.config.relayUrl,
            connected: rs?.connected ?? false,
            agentId: rs?.agentId ?? '',
            clients: rs?.clients ?? 0,
            // Способ, которым агент ходит на relay (маскировка, свой адрес, короткие запросы).
            dial: describeDial(readRelayDial(this.config, process.env, () => undefined)),
          }
        : { configured: false },
    });
  }

  private async filesOp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    const body = await this.readJson(req, res);
    try {
      const result = await runFileOp(this.files, body);
      this.sendJson(res, 200, { result });
    } catch (err) {
      this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /** Загрузка файла в LAN: тело запроса стримится прямо на диск. Отдельный эндпоинт,
   *  а не /api/files/op, потому что там тело ограничено 64 КиБ и разбирается как JSON —
   *  для файлов это и медленно (base64), и попросту мало. */
  private async fileUpload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    try {
      await this.files.uploadStream(url.searchParams.get('root') ?? '', url.searchParams.get('path') ?? '', req);
      this.sendJson(res, 200, { ok: true });
    } catch (err) {
      this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /** Картинка из буфера клиента: тело запроса — сам файл, ответ — путь на хосте, который
   *  клиент вставит в терминал (paste-image.ts). */
  private async pasteImage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const file = await this.pastes.saveStream(
        url.searchParams.get('type') ?? '',
        req,
        url.searchParams.get('name') ?? undefined,
      );
      this.sendJson(res, 200, { path: file });
    } catch (err) {
      this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  private async filesList(res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    try {
      const entries = await this.files.listDir(url.searchParams.get('root') ?? '', url.searchParams.get('path') ?? '');
      return this.sendJson(res, 200, { entries });
    } catch (err) {
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  private async fileRead(res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    try {
      const content = await this.files.readFile(url.searchParams.get('root') ?? '', url.searchParams.get('path') ?? '');
      return this.sendJson(res, 200, { content });
    } catch (err) {
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  private async fileStatHttp(res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    try {
      const stat = await this.files.statFile(url.searchParams.get('root') ?? '', url.searchParams.get('path') ?? '');
      return this.sendJson(res, 200, { stat });
    } catch (err) {
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
  }

  /** Картинка по абсолютному пути из сообщения чата (миниатюры). Все проверки — в
   *  `FileService.imageStream`: realpath, разрешённые каталоги, растр по сигнатуре, 20 МиБ.
   *  Отдаётся типом, узнанным по содержимому; `nosniff` и песочница не дают браузеру
   *  истолковать ответ как документ на нашем origin. Параметр `session` на LAN не нужен:
   *  гостей здесь нет (он есть в запросе ради одного вида на оба провода). */
  private async fileImage(res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    let image: Awaited<ReturnType<FileService['imageStream']>>;
    try {
      image = await this.files.imageStream(url.searchParams.get('path') ?? '');
    } catch (err) {
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
    res.writeHead(200, {
      'Content-Type': image.mime,
      'Content-Length': String(image.size),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    });
    // Потоком: 20 МиБ в память не читаются. Сбой чтения посреди ответа рвёт соединение —
    // заголовки уже ушли, и дописать нечего.
    pipeline(image.stream, res, (err) => {
      if (err) res.destroy();
    });
  }

  /** Стрим файла с поддержкой Range (нативное видео/скачивание, LAN). */
  private async fileDownload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.files) return this.sendJson(res, 503, { error: 'file browser unavailable' });
    let info: { path: string; size: number; mime: string };
    try {
      info = await this.files.resolveFile(url.searchParams.get('root') ?? '', url.searchParams.get('path') ?? '');
    } catch (err) {
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
    const { path: filePath, size, mime } = info;
    const range = req.headers.range;
    const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : size - 1;
      if (Number.isNaN(start) || start >= size || start < 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return void res.end();
      }
      end = Math.min(end, size - 1);
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        ...DOWNLOAD_HEADERS,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(size),
        'Accept-Ranges': 'bytes',
        ...DOWNLOAD_HEADERS,
      });
      fs.createReadStream(filePath).pipe(res);
    }
  }

  private async killSession(res: ServerResponse, name: string): Promise<void> {
    try {
      await this.sessions.kill(name);
      this.sendJson(res, 200, { ok: true });
    } catch (err) {
      // Валидация имени (sessions.ts) бросает Error без .code → 422 (запрос клиента некорректен).
      // Остальное — реальный вызов tmux (execFile всегда проставляет .code): 404, только если
      // это точно «сессии нет» по тексту ошибки; прочие сбои (ENOENT и т.п.) — честные 500.
      const code = (err as { code?: unknown }).code;
      if (code === undefined) return this.sendJson(res, 422, { error: (err as Error).message });
      if (this.isSessionNotFound(err)) return this.sendJson(res, 404, { error: (err as Error).message });
      this.sendJson(res, 500, { error: 'internal error' });
    }
  }

  /** true, если ошибка tmux означает «такой сессии нет» (а не сбой tmux/системы).
   *  Учитывает и «нет сервера tmux вовсе» (kill-session последней сессии сервера
   *  сам его останавливает) — это тоже «сессии нет», как и для sessions.ts list().
   *  Голое «error connecting» НЕ матчим: оно сопровождает и «No such file or directory»
   *  (сервера нет → 404), и «Permission denied» (реальный сбой сокета → 500). Первое
   *  покрыто отдельной альтернативой, второе честно уходит в 500. */
  private isSessionNotFound(err: unknown): boolean {
    const e = err as { message?: unknown; stderr?: unknown };
    const text = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.stderr === 'string' ? e.stderr : ''}`;
    return /can't find session|session not found|no server running|no such file or directory/i.test(text);
  }

  private async pushSubscribe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.push) return this.sendJson(res, 503, { error: 'push not configured' });
    const body = await this.readJson(req, res);
    try {
      await this.push.subscribe(body.subscription);
    } catch (err) {
      // push.subscribe валидирует форму подписки и бросает Error на невалидной — это
      // некорректный запрос клиента (400), а не внутренняя ошибка сервера (500).
      return this.sendJson(res, 400, { error: (err as Error).message });
    }
    this.sendJson(res, 200, { ok: true });
  }

  /** Текущее состояние удержания сна: активно ли и поддерживается ли платформой. */
  private caffeinateState(): { active: boolean; supported: boolean } {
    return (
      this.caffeinate?.state?.() ?? {
        active: this.caffeinate?.isActive() ?? false,
        supported: this.caffeinate?.supported ?? false,
      }
    );
  }

  private async setCaffeinate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    // `active` — обычное удержание сна, `lid` — режим закрытой крышки (macOS); хватит одного.
    if (typeof body.active !== 'boolean' && typeof body.lid !== 'boolean')
      return this.sendJson(res, 422, { error: 'expected { active: boolean } or { lid: boolean }' });
    if (!this.caffeinate?.supported) return this.sendJson(res, 503, { error: 'caffeinate unavailable' });
    if (this.caffeinate.apply) await this.caffeinate.apply(body);
    else if (typeof body.active === 'boolean') this.caffeinate.set(body.active);
    this.sendJson(res, 200, this.caffeinateState());
  }

  private removeDevice(res: ServerResponse, fingerprint: string): void {
    const list = loadAuthorized();
    saveAuthorized(list.filter((d) => d.fingerprint !== fingerprint));
    this.sendJson(res, 200, { ok: true });
  }

  /** Проверяет cookie-авторизацию запроса. */
  private authed(req: IncomingMessage): boolean {
    const cookie = parseCookies(req.headers.cookie).get(COOKIE_NAME);
    return checkCookie(cookie, this.config.cookieSecret);
  }

  /** Defense-in-depth поверх SameSite=Lax: если Origin задан, его host должен
   *  совпадать с Host запроса. CLI-клиенты Origin не шлют — пропускаем. */
  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  private async readJson(req: IncomingMessage, res: ServerResponse, limit = BODY_LIMIT): Promise<Record<string, unknown>> {
    const buf = await readBody(req, res, limit);
    if (buf.length === 0) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new BadJsonError();
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new BadJsonError();
    const body = parsed as Record<string, unknown>;
    if (buf.length > BODY_LIMIT && body.action !== 'autosave-layout') {
      this.sendJson(res, 413, { error: 'request body too large' });
      throw new PayloadTooLargeError();
    }
    return body;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length });
    res.end(data);
  }

  /** Раздаёт статику из packages/agent/static с SPA-fallback и защитой от traversal. */
  private serveStatic(res: ServerResponse, pathname: string): void {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const full = path.normalize(path.join(this.staticDir, rel));
    if (full !== this.staticDir && !full.startsWith(this.staticDir + path.sep)) {
      this.sendJson(res, 403, { error: 'forbidden' });
      return;
    }
    if (this.isFile(full)) return this.sendFile(res, full);
    // SPA-fallback: неизвестные не-/api пути → index.html (или заглушка).
    const index = path.join(this.staticDir, 'index.html');
    if (this.isFile(index)) return this.sendFile(res, index);
    const buf = Buffer.from(PLACEHOLDER_HTML, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': NO_CACHE,
      'Content-Length': buf.length,
      ...SECURITY_HEADERS,
    });
    res.end(buf);
  }

  private isFile(file: string): boolean {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }

  private sendFile(res: ServerResponse, full: string): void {
    const type = MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream';
    const relFromRoot = path.relative(this.staticDir, full).split(path.sep);
    const cache = relFromRoot[0] === 'assets' ? IMMUTABLE_CACHE : NO_CACHE;
    const data = fs.readFileSync(full);
    const headers = { ...SECURITY_HEADERS };
    if (relFromRoot.join('/') === 'visualization.html') headers['Content-Security-Policy'] = VISUALIZATION_CSP;
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'Content-Length': data.length, ...headers });
    res.end(data);
  }

  /** Обрабатывает WS-upgrade: путь /ws/term/:name, Origin-гейт и cookie-проверка ДО upgrade. */
  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = /^\/ws\/term\/(.+)$/.exec(url.pathname);
    if (!match && !(url.pathname === '/ws/term' && url.searchParams.has('name'))) {
      socket.destroy();
      return;
    }
    if (!this.originAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this.authed(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    let name: string;
    try {
      name = url.pathname === '/ws/term' ? url.searchParams.get('name')! : decodeURIComponent(match![1]!);
    } catch {
      socket.destroy();
      return;
    }
    // Ссылка на СУЩЕСТВУЮЩУЮ сессию (её мог завести пользователь через `tm`, тогда имя
    // берётся из каталога и может содержать точку). В tmux имя разрешается в ID через точное сравнение.
    if (!isExistingSessionName(name)) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (this.termHandler) this.termHandler(ws, name);
      else ws.close(1011, 'terminal handler not ready');
    });
  }
}

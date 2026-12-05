import type { VoiceRequest, VoiceResult } from '@termhub/protocol/voice';
import type { WorkbenchRequest, WorkbenchResult } from '@termhub/protocol/workbench';
// Remote-транспорт клиента: одно WS-соединение к relay, E2E-хендшейк с агентом
// (hello → hello-ok → hello-fin → два secretstream-потока) и мультиплекс
// терминалов по channel фрейма. Зеркало агентского RelayLink (см. agent/relay-link.ts):
// роль клиента — 'client'. Relay содержимого не видит. Тянет libsodium — грузится
// лениво (динамический import из remote.ts), в LAN-бандл не попадает.

import {
  decodeFrame,
  encodeFrame,
  frameJson,
  FrameType,
  jsonFrame,
  makeDecryptor,
  makeEncryptor,
  parseCaps,
  sessionKeys,
  sign,
  verify,
  handshakeTranscript,
  serverHandshakeTranscript,
  type Decryptor,
  type Encryptor,
  type Frame,
  type Identity,
  type SessionInfo,
  type FileEntry,
  type FileContent,
  type TerminalMode,
} from '@termhub/protocol';

import { openRelaySocket } from './relay-socket';
import { b64, unb64 } from './b64';
import { parseTerminalState, resizePayload } from './ws-frames';
import { feedQuery } from './api';
import type { ActResult, ChatAction, CommandsResult, LiveResult } from '@termhub/protocol/chat';

import type {
  CaffeinateState,
  DetailResult,
  DeviceInfo,
  DeviceScope,
  FeedOptions,
  FeedResult,
  FileStat,
  ShareInfo,
} from './api';
import type {
  CreateSessionInput,
  DirGroup,
  TermChannel,
  TermChannelOpts,
  Transport,
} from './transport';

/** Контрольный канал (LIST/CREATE/KILL/LIST_RESULT) — как у агента, всегда 0. */
const CONTROL_CHANNEL = 0;
/** Терминалы нумеруются с 1 (0 занят контролем). */
const FIRST_TERM_CHANNEL = 1;
/** Тайм-аут ответа на LIST (покрывает и начальный хендшейк). */
const LIST_TIMEOUT_MS = 10_000;
/** Срок ответа на действие чата. Агент нажимает клавиши и после каждого шага ждёт экран:
 *  отправка поверх текста в строке — около 8 с, перед ней в очереди сессии может стоять
 *  сверка списка команд (до ~10 с) и ещё одно действие. Общий 10-секундный срок сдавался
 *  раньше агента, и повтор доставлял запрос второй раз. */
const ACT_TIMEOUT_MS = 45_000;
// Молчание агента на объявление возможностей: старый агент незнакомый кадр просто
// игнорирует, поэтому ждать ответа как обычного запроса нельзя — 2 с и «не умеет».
const CAPS_TIMEOUT_MS = 2000;
// Сколько ещё правдоподобен ответ на запрос ленты, который сдался по таймауту. Позже
// этого срока ответ считается потерянным, а долг — недействительным: иначе один
// неоплаченный долг съедал бы ответ каждого следующего запроса и лента молча умирала
// бы до реконнекта.
//
// Два значит «короче периода опроса ленты» (3 с), а не замер: сколько именно опаздывает
// потерянный ответ, померить нечем — кадр идёт без идентификатора запроса, и точное
// сопоставление стоило бы побайтового совпадения тел LAN и relay, на котором держится
// общая фикстура агента (feed-fixture.ts). Остаточный риск — одна чужая страница на
// экране, который и так перезапрашивает.
const FEED_STALE_MS = 2000;
/** Тайм-аут ответа на экшены Gradle: `tasks` ждёт настоящий `gradle tasks --all`,
 *  у которого на стороне агента свой потолок 180 с — общий 10-секундный обрывал бы
 *  первое открытие вкладки на холодном демоне. */
const GRADLE_TIMEOUT_MS = 190_000;
/** Backoff реконнекта: старт 1 с, удвоение до потолка 15 с. */
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 15_000;
/** Сколько ждём ответа на проверку связи. Мёртвое соединение не рвётся, а молчит:
 *  после сна вкладки или смены сети сокет числится открытым, хотя по нему уже ничего
 *  не придёт, — и без проверки транспорт ждал бы его вечно. */
const PROBE_TIMEOUT_MS = 3_000;
/** Тишина дольше этого на видимой странице — повод проверить связь. */
const HEARTBEAT_MS = 15_000;
/** Соединение, не дошедшее до потока за это время, бросаем и пробуем заново. */
const CONNECT_TIMEOUT_MS = 12_000;
/** Длина челленджа свежести; должна совпадать с CHALLENGE_BYTES агента. */
const CHALLENGE_BYTES = 32;

const utf8dec = new TextDecoder();

/** Часы для сроков: монотонные, а не настенные. Сдвиг системного времени и сон машины
 *  гасили бы срок долга досрочно — ровно в ту дыру, которую долг и закрывает. */
function monotonicNow(): number {
  return performance.now();
}

/** Статус relay-линка для оркестратора (баннер «подключение/переподключение»).
 *  `outdated` — рассинхрон версий протокола между этим бандлом и агентом: чинится
 *  только обновлением кода, поэтому реконнект бессмысленен (см. onHandshakeFrame). */
export type LinkStatus = 'connecting' | 'online' | 'reconnecting' | 'unauthorized' | 'closed' | 'outdated';

/** Состояние WS-соединения по мере хендшейка. */
type LinkState = 'connecting' | 'handshaking' | 'streaming' | 'closed';

/** Живой терминал (мультиплекс нескольких pty в одном connId). */
interface TermEntry {
  channel: number;
  session: string;
  opts: TermChannelOpts;
  /** true после OPEN_OK; сбрасывается на реконнекте (пере-OPEN). */
  opened: boolean;
  /** Терминал уже открывался: экран клиента несёт прежнее содержимое. */
  everOpened?: boolean;
}

/** Полезная нагрузка OPEN. Просьба о режиме едет именно здесь: терминал relay
 *  создаётся на OPEN, и к первому RESIZE решение агентом уже принято. */
function openPayload(entry: TermEntry): { session: string; mode?: TerminalMode; resume?: true; passive?: true } {
  return {
    session: entry.session,
    ...(entry.opts.mode ? { mode: entry.opts.mode } : {}),
    // Пере-OPEN после обрыва: агент пришлёт только видимый экран, а не снимок с историей —
    // она у клиента уже есть и иначе удваивалась бы на каждом обрыве.
    ...(entry.everOpened ? { resume: true as const } : {}),
    // Зритель размера (окошко чата): терминал открывается, не задавая размер окна сессии.
    ...(entry.opts.passive ? { passive: true as const } : {}),
  };
}

/** Ожидающий LIST_RESULT (FIFO — за раз в полёте обычно один). */
interface PendingList {
  resolve: (sessions: SessionInfo[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий CREATE_OK / Error(create-failed) (FIFO — создания сериализованы модалкой).
 *  `name` — запрошенное имя: им резолвимся, если CreateOk пришёл без `session` (старый агент). */
interface PendingCreate {
  name: string;
  resolve: (name: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий CAFFEINATE_RESULT (FIFO). */
interface PendingCaffeinate {
  resolve: (state: CaffeinateState) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий PUSH_KEY_RESULT (FIFO). */
interface PendingPushKey {
  resolve: (key: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий CAPABILITIES_RESULT. Он всегда один: кадр без id, поэтому очередь
 *  из нескольких обменов разъезжалась бы при таймауте — опоздавший ответ достался
 *  бы соседу. Молчание — не ошибка: истёкший таймер резолвит пустым списком. */
interface PendingCaps {
  resolve: (caps: string[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий FEED_RESULT. Слот один, как у возможностей: кадр идёт без идентификатора
 *  запроса, и очередь из нескольких разъехалась бы на первом же таймауте — опоздавший
 *  ответ достался бы соседу. Запрос в полёте поэтому тоже один. */
interface PendingFeed {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAddresses {
  resolve: (urls: string[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий DIRS_RESULT (FIFO). */
interface PendingDirs {
  resolve: (groups: DirGroup[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий FILES_LIST_RESULT (FIFO). */
interface PendingFilesList {
  resolve: (entries: FileEntry[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий FILE_READ_RESULT (FIFO). */
interface PendingFileRead {
  resolve: (content: FileContent) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий SHARE_RESULT (FIFO). */
interface PendingShare {
  resolve: (info: ShareInfo) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий DEVICES_RESULT (FIFO) — для devices() и revoke(). */
interface PendingDevices {
  resolve: (devices: DeviceInfo[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий FILE_STAT_RESULT (FIFO). */
interface PendingFileStat {
  resolve: (stat: FileStat) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Ожидающий FILE_CHUNK_DATA (FIFO). */
interface PendingFileChunk {
  resolve: (chunk: Uint8Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RelayTransportOpts {
  /** ws(s)://host/relay */
  url: string;
  identity: Identity;
  /** Агент: agentId (== fingerprint(edPub)) и его публичный ключ (base64). */
  agent: { agentId: string; edPub: string };
  /** Имя этого устройства (шлётся в hello). */
  clientName: string;
  /** Уведомление оркестратора о статусе линка. */
  onLink?: (status: LinkStatus) => void;
  onScope?: (scope: DeviceScope | null, changed: boolean) => void;
}

/** Remote-транспорт поверх relay с E2E до агента. */
export class RelayTransport implements Transport {
  readonly mode = 'relay' as const;
  get storageKey(): string { return `relay:${this.agentId}:${b64(this.identity.edPub)}`; }

  /** Поток E2E установлен — соединение готово принимать LIST/CREATE/KILL. */
  get isStreaming(): boolean {
    return this.state === 'streaming';
  }

  /** Ограничение доступа этого клиента (гость), приходит с ListResult; null — полный доступ. */
  private _clientScope: DeviceScope | null = null;
  private scopeConfirmed = false;
  get clientScopeConfirmed(): boolean { return this.scopeConfirmed; }
  get clientScope(): DeviceScope | null {
    return this._clientScope;
  }

  private readonly url: string;
  private readonly identity: Identity;
  private readonly agentId: string;
  private readonly agentEdPub: Uint8Array;
  private readonly clientName: string;
  private readonly onLink?: (status: LinkStatus) => void;
  private readonly onScope?: RelayTransportOpts['onScope'];

  private ws?: WebSocket;
  private state: LinkState = 'connecting';
  private stopped = false;
  private encryptor?: Encryptor;
  private decryptor?: Decryptor;
  /** Свежий челлендж этой сессии: агент подписывает им свой header, и без валидной
   *  подписи мы не входим в streaming (защита от переигрывания записанного потока). */
  private challenge?: Uint8Array;
  /** Кадры, накопленные до установления потока (flush на streaming). */
  private outbox: Uint8Array[] = [];
  private readonly terminals = new Map<number, TermEntry>();
  private nextChannel = FIRST_TERM_CHANNEL;
  private pendingList: PendingList[] = [];
  private pendingCreate: PendingCreate[] = [];
  private pendingCaffeinate: PendingCaffeinate[] = [];
  private pendingPushKey: PendingPushKey[] = [];
  private pendingAddresses: PendingAddresses[] = [];
  /** Обмен возможностями этого подключения — идущий или уже завершённый (ADR 0018,
   *  §10: обмен один на подключение). Повторный вызов переиспользует его, поэтому
   *  чужого ожидающего у опоздавшего ответа просто нет. */
  private capsExchange?: Promise<string[]>;
  private capsPending?: PendingCaps;
  private pendingFeed?: PendingFeed;
  /** Запросы ленты, ждущие своей очереди: на проводе их всегда не больше одного. */
  private feedQueue: Array<() => void> = [];
  /** Сроки ответов, которые уже никому не предназначены: запрос сдался по таймауту, а
   *  ответ на него всё ещё может прийти. Такой съедается, иначе достался бы следующему
   *  ожидающему как его собственный — сопоставить их по кадру нечем. Сроки идут по
   *  возрастанию, просроченные забываются: долг не переживает своего запроса. */
  private feedOwed: number[] = [];
  // Сопоставление ответов по id, а НЕ по порядку (FIFO): агент обрабатывает кадры
  // асинхронно, время ответа зависит от размера каталога/файла, а таймаут вырезал
  // ожидающего из середины очереди — дальше все ответы съезжали на один. Для чанков
  // скачивания это давало ТИХУЮ порчу файла (правильный размер, перемешанные куски).
  private pendingDirs = new Map<number, PendingDirs>();
  private pendingFilesList = new Map<number, PendingFilesList>();
  private pendingFileRead = new Map<number, PendingFileRead>();
  private pendingShare: PendingShare[] = [];
  private pendingDevices: PendingDevices[] = [];
  private pendingFileStat = new Map<number, PendingFileStat>();
  private pendingFileChunk = new Map<number, PendingFileChunk>();
  /** Общий счётчик id для файловых/каталожных запросов. */
  private fileReqId = 0;
  // Repo — id-матчинг (Map): diff нескольких файлов может лететь конкурентно, FIFO не годится.
  private pendingRepo = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private repoReqId = 0;
  private pendingFileOp = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private fileOpReqId = 0;
  /** Запросы чата (Live/Act/Commands): корреляция по `id`, очереди «один в полёте» нет —
   *  ответ опоздавшему запросу чужим не достаётся, потому что id у него свой. */
  private pendingChat = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private chatReqId = 0;
  private pendingGradle = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private gradleReqId = 0;
  private backoff = BACKOFF_START_MS;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** Когда по потоку последний раз что-то пришло (монотонные часы). */
  private lastRx = 0;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  /** Был ли поток установлен хоть раз — влияет на статус (connecting vs reconnecting). */
  private everStreamed = false;

  constructor(opts: RelayTransportOpts) {
    this.url = opts.url;
    this.identity = opts.identity;
    this.agentId = opts.agent.agentId;
    this.agentEdPub = unb64(opts.agent.edPub);
    this.clientName = opts.clientName;
    this.onLink = opts.onLink;
    this.onScope = opts.onScope;
    this.connect();
    // Возврат PWA из фона (Android усыпляет WS) / вернулась сеть — реконнектим сразу.
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onVisible);
    // pageshow — возврат страницы из кэша навигации (iOS): visibilitychange там не приходит.
    window.addEventListener('pageshow', this.onVisible);
    this.heartbeat = setInterval(() => {
      if (this.stopped || document.visibilityState !== 'visible') return;
      if (this.state === 'streaming' && performance.now() - this.lastRx >= HEARTBEAT_MS) this.probe();
    }, HEARTBEAT_MS);
  }

  private onVisible = (): void => {
    if (document.visibilityState !== 'visible' || this.stopped) return;
    this.backoff = BACKOFF_START_MS; // сброс — следующий цикл (если нужен) снова с 1с
    const dead = !this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      this.connect();
    } else if (dead) {
      this.connect();
    } else {
      // Сокет числится живым — но после сна вкладки это ничего не значит: проверяем.
      this.probe();
    }
  };

  /** Проверка связи: Ping агенту сквозь поток; любой входящий кадр — ответ. Молчание
   *  дольше PROBE_TIMEOUT_MS — соединение мертво, бросаем его и подключаемся заново. */
  private probe(): void {
    if (this.state !== 'streaming' || this.probeTimer) return;
    const ws = this.ws;
    this.sendFrame(encodeFrame({ type: FrameType.Ping, channel: CONTROL_CHANNEL, payload: new Uint8Array(0) }));
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined;
      if (this.ws === ws) this.dropSocket();
    }, PROBE_TIMEOUT_MS);
  }

  // ── Соединение и хендшейк ─────────────────────────────────────────────────

  private connect(): void {
    if (this.stopped) return;
    this.state = 'connecting';
    this.onLink?.(this.everStreamed ? 'reconnecting' : 'connecting');
    const ws = openRelaySocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = (): void => this.send({ t: 'connect', agentId: this.agentId });
    ws.onmessage = (ev: MessageEvent): void => this.onMessage(ws, ev);
    ws.onclose = (): void => this.onClose(ws);
    ws.onerror = (): void => {}; // за onerror всегда идёт onclose
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && this.state !== 'streaming') this.dropSocket();
    }, CONNECT_TIMEOUT_MS);
  }

  private onMessage(ws: WebSocket, ev: MessageEvent): void {
    if (this.ws !== ws) return;
    if (typeof ev.data === 'string') {
      this.onText(ev.data);
      return;
    }
    if (ev.data instanceof ArrayBuffer) this.onBinary(new Uint8Array(ev.data));
  }

  private onText(data: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed !== 'object' || parsed === null) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.t === 'connected') this.startHandshake();
    else if (msg.t === 'error') {
      // agent-offline и пр. — соединение закроется, реконнект в onClose.
      this.onLink?.(this.everStreamed ? 'reconnecting' : 'connecting');
    }
  }

  /** Шлёт plaintext hello внутри DATA-фрейма (канал 0) — агент проверит fingerprint.
   *  nonce — наш челлендж свежести: им агент обязан подписать hello-ok, иначе relay
   *  мог бы переиграть нам записанный поток агента. */
  private startHandshake(): void {
    this.state = 'handshaking';
    this.challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
    this.sendRaw(
      jsonFrame(FrameType.Data, 0, {
        t: 'hello',
        edPub: b64(this.identity.edPub),
        name: this.clientName,
        nonce: b64(this.challenge),
      }),
    );
  }

  private onBinary(payload: Uint8Array): void {
    if (this.state === 'handshaking') {
      this.onHandshakeFrame(payload);
      return;
    }
    if (this.state !== 'streaming' || !this.decryptor) return;
    let plain: Uint8Array;
    try {
      plain = this.decryptor.pull(payload);
    } catch {
      this.dropSocket(); // подделка/рассинхрон — переустановим соединение
      return;
    }
    // Расшифрованный кадр — доказательство живой связи (подделать его relay не может).
    this.lastRx = performance.now();
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
    let frame: Frame;
    try {
      frame = decodeFrame(plain);
    } catch {
      return;
    }
    this.dispatch(frame);
  }

  private onHandshakeFrame(payload: Uint8Array): void {
    let frame: Frame;
    try {
      frame = decodeFrame(payload);
    } catch {
      return;
    }
    if (frame.type === FrameType.Error) {
      // Гасим транспорт НАВСЕГДА только если дело в доступе (нужен новый пейринг).
      // Прочие отказы хендшейка (внутренняя ошибка, рассинхрон версий, битый кадр) —
      // транзиентны: раньше любая из них намертво убивала транспорт без реконнекта.
      let code = '';
      try {
        code = frameJson<{ code?: string }>(frame).code ?? '';
      } catch {
        code = '';
      }
      if (code === 'unauthorized' || code === 'revoked') {
        this.stopped = true;
        this.onLink?.('unauthorized');
      } else if (code === 'bad-hello') {
        // Агент не понял форму нашего hello — значит этот бандл старее агента.
        // Реконнект будет отвергнут ровно так же, поэтому крутить его бессмысленно:
        // лечится только обновлением кода.
        this.stopped = true;
        this.onLink?.('outdated');
      }
      this.dropSocket();
      return;
    }
    if (frame.type !== FrameType.Data) return;
    let msg: { t?: unknown; header?: unknown; nonce?: unknown; sig?: unknown };
    try {
      msg = JSON.parse(utf8dec.decode(frame.payload)) as {
        t?: unknown;
        header?: unknown;
        nonce?: unknown;
        sig?: unknown;
      };
    } catch {
      return;
    }
    if (msg.t !== 'hello-ok' || typeof msg.header !== 'string') return;
    // Агент обязан прислать челлендж свежести — без него сессию не начинаем (иначе
    // относительно replay мы вернулись бы к старому, уязвимому поведению).
    if (typeof msg.nonce !== 'string') return;

    const serverHeader = unb64(msg.header);
    // ...и обязан подписать свой header НАШИМ челленджем. Без этой проверки relay мог,
    // вообще не связываясь с агентом, отдать записанный hello-ok и записанные чанки:
    // ключи детерминированы статическими Ed25519, поэтому старый поток расшифровался бы
    // снова и отрисовался как живая сессия (дашборд, терминал, файлы).
    // Поля подписи нет вовсе — агент старее этого бандла (протокольный рассинхрон),
    // и реконнект ничего не изменит. Это НЕ то же самое, что неверная подпись ниже.
    if (typeof msg.sig !== 'string') {
      this.stopped = true;
      this.onLink?.('outdated');
      this.dropSocket();
      return;
    }
    if (!this.challenge) {
      this.dropSocket();
      return;
    }
    let serverOk = false;
    try {
      serverOk = verify(this.agentEdPub, serverHandshakeTranscript(this.challenge, serverHeader), unb64(msg.sig));
    } catch {
      serverOk = false;
    }
    // Подпись ЕСТЬ, но не сходится — это не версии, а подделка: либо relay переигрывает
    // запись, либо ключ не тот. Обновление кода тут не при чём, поэтому НЕ 'outdated':
    // иначе враждебный relay мог бы гонять клиент по перезагрузкам.
    if (!serverOk) {
      this.dropSocket();
      return;
    }
    this.challenge = undefined; // одноразовый

    const { rx, tx } = sessionKeys('client', this.identity, this.agentEdPub);
    this.encryptor = makeEncryptor(tx);
    this.decryptor = makeDecryptor(rx, serverHeader);
    // hello-fin — plaintext (последний кадр до потоков): свой header + подпись
    // транскрипта (челлендж ‖ наш header ‖ header агента) долговременным ключом.
    const sig = sign(this.identity.edSec, handshakeTranscript(unb64(msg.nonce), this.encryptor.header, serverHeader));
    this.sendRaw(
      jsonFrame(FrameType.Data, 0, { t: 'hello-fin', header: b64(this.encryptor.header), sig: b64(sig) }),
    );
    this.state = 'streaming';
    this.everStreamed = true;
    this.lastRx = performance.now();
    clearTimeout(this.connectTimer);
    this.backoff = BACKOFF_START_MS;
    this.onLink?.('online');
    this.onStreamReady();
  }

  /**
   * Поток установлен: сначала пере-открываем терминалы (OPEN каждого активного
   * channel), и только потом сливаем очередь. Иначе DATA/RESIZE, накопленные в
   * outbox пока шёл хендшейк (state !== 'streaming'), ушли бы агенту раньше
   * OPEN своего канала и были бы им отброшены — это верно и для первого
   * подключения (терминал мог открыться до завершения хендшейка), и для
   * реконнекта.
   */
  private onStreamReady(): void {
    for (const entry of this.terminals.values()) {
      entry.opened = false;
      this.sendEncrypted(jsonFrame(FrameType.Open, entry.channel, openPayload(entry)));
    }
    const queued = this.outbox;
    this.outbox = [];
    for (const bytes of queued) this.sendEncrypted(bytes);
  }

  /** Достаёт ожидающего по id из ответа. Ответ без id (старый агент) не сопоставляем:
   *  лучше дать запросу честно упасть по таймауту, чем отдать ЧУЖОЙ результат. */
  private takePending<T extends { timer: ReturnType<typeof setTimeout> }>(
    map: Map<number, T>,
    frame: Frame,
  ): T | undefined {
    let id: unknown;
    try {
      id = frameJson<{ id?: unknown }>(frame).id;
    } catch {
      return undefined;
    }
    if (typeof id !== 'number') return undefined;
    const pending = map.get(id);
    if (pending) map.delete(id);
    return pending;
  }

  private dispatch(frame: Frame): void {
    switch (frame.type) {
      case FrameType.ListResult: {
        const pending = this.pendingList.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        let sessions: SessionInfo[] = [];
        try {
          const r = frameJson<{ sessions: SessionInfo[]; scope?: DeviceScope | null }>(frame);
          if (!Array.isArray(r.sessions)) throw new Error('Invalid session list');
          const scope = r.scope ?? null;
          if (scope && (typeof scope.session !== 'string' || !scope.session || typeof scope.write !== 'boolean' || typeof scope.files !== 'boolean')) throw new Error('Invalid device scope');
          sessions = r.sessions;
          const changed = this.scopeConfirmed && JSON.stringify(this._clientScope) !== JSON.stringify(scope);
          const first = !this.scopeConfirmed;
          this._clientScope = scope;
          this.scopeConfirmed = true;
          if (first || changed) this.onScope?.(scope, changed);
        } catch {
          pending.reject(new Error('Invalid session list')); return;
        }
        pending.resolve(sessions);
        return;
      }
      case FrameType.CreateOk: {
        const pending = this.pendingCreate.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        let created: { session?: unknown } = {};
        try {
          created = frameJson<{ session?: unknown }>(frame);
        } catch {
          /* битый payload — считаем, что создано запрошенное имя */
        }
        pending.resolve(typeof created.session === 'string' && created.session ? created.session : pending.name);
        return;
      }
      case FrameType.CaffeinateResult: {
        const pending = this.pendingCaffeinate.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        let state: CaffeinateState = { active: false, supported: false };
        try {
          state = frameJson<CaffeinateState>(frame);
        } catch {
          state = { active: false, supported: false };
        }
        pending.resolve(state);
        return;
      }
      case FrameType.PushKeyResult: {
        const pending = this.pendingPushKey.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        let key = '';
        try {
          key = frameJson<{ key: string }>(frame).key ?? '';
        } catch {
          key = '';
        }
        pending.resolve(key);
        return;
      }
      case FrameType.CapabilitiesResult: {
        const pending = this.capsPending;
        if (!pending) return; // опоздавший или лишний ответ — обмен уже закрыт
        this.capsPending = undefined;
        clearTimeout(pending.timer);
        let caps: string[] = [];
        try {
          caps = parseCaps(frameJson<{ caps?: unknown }>(frame).caps);
        } catch {
          caps = [];
        }
        pending.resolve(caps);
        return;
      }
      case FrameType.FeedResult: {
        if (this.takeOwedFeedReply()) return; // ответ тому, кто уже сдался по таймауту
        const pending = this.pendingFeed;
        if (!pending) return; // опоздавший ответ: его ожидающего уже нет
        this.pendingFeed = undefined;
        clearTimeout(pending.timer);
        try {
          pending.resolve(frameJson<FeedResult>(frame));
        } catch {
          // Битый payload — это сломанный провод, а не отказ ленты: у отказа есть причина.
          pending.reject(new Error('bad feed result'));
        }
        return;
      }
      case FrameType.AddressesResult: {
        const pending = this.pendingAddresses.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        let urls: string[] = [];
        try {
          const got = frameJson<{ urls?: unknown }>(frame).urls;
          urls = Array.isArray(got) ? got.filter((u): u is string => typeof u === 'string') : [];
        } catch {
          urls = [];
        }
        pending.resolve(urls);
        return;
      }
      case FrameType.DirsResult: {
        const pending = this.takePending(this.pendingDirs, frame);
        if (!pending) return;
        clearTimeout(pending.timer);
        let groups: DirGroup[] = [];
        try {
          groups = frameJson<{ dirs: DirGroup[] }>(frame).dirs ?? [];
        } catch {
          groups = [];
        }
        pending.resolve(groups);
        return;
      }
      case FrameType.FilesListResult: {
        const pending = this.takePending(this.pendingFilesList, frame);
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          const r = frameJson<{ entries?: FileEntry[]; error?: string }>(frame);
          if (r.error) pending.reject(new Error(r.error));
          else pending.resolve(r.entries ?? []);
        } catch {
          pending.reject(new Error('bad files-list result'));
        }
        return;
      }
      case FrameType.FileReadResult: {
        const pending = this.takePending(this.pendingFileRead, frame);
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          const r = frameJson<{ content?: FileContent; error?: string }>(frame);
          if (r.error || !r.content) pending.reject(new Error(r.error ?? 'no content'));
          else pending.resolve(r.content);
        } catch {
          pending.reject(new Error('bad file-read result'));
        }
        return;
      }
      case FrameType.RepoResult: {
        let r: { id?: number; result?: unknown; error?: string };
        try {
          r = frameJson(frame);
        } catch {
          return;
        }
        if (typeof r.id !== 'number') return;
        const pending = this.pendingRepo.get(r.id);
        if (!pending) return;
        this.pendingRepo.delete(r.id);
        clearTimeout(pending.timer);
        if (r.error) pending.reject(new Error(r.error));
        else pending.resolve(r.result);
        return;
      }
      case FrameType.GradleResult: {
        let r: { id?: number; result?: unknown; error?: string };
        try {
          r = frameJson(frame);
        } catch {
          return;
        }
        if (typeof r.id !== 'number') return;
        const pending = this.pendingGradle.get(r.id);
        if (!pending) return;
        this.pendingGradle.delete(r.id);
        clearTimeout(pending.timer);
        if (r.error) pending.reject(new Error(r.error));
        else pending.resolve(r.result);
        return;
      }
      case FrameType.LiveResult:
      case FrameType.ActResult:
      case FrameType.VoiceResult:
      case FrameType.WorkbenchResult:
      case FrameType.CommandsResult: {
        let r: { id?: number } & Record<string, unknown>;
        try {
          r = frameJson(frame);
        } catch {
          return;
        }
        if (typeof r.id !== 'number') return;
        const pending = this.pendingChat.get(r.id);
        if (!pending) return; // опоздавший ответ: запрос уже сдался по сроку
        this.pendingChat.delete(r.id);
        clearTimeout(pending.timer);
        const { id: _id, ...body } = r;
        pending.resolve(body);
        return;
      }
      case FrameType.FileOpResult: {
        let r: { id?: number; result?: unknown; error?: string };
        try {
          r = frameJson(frame);
        } catch {
          return;
        }
        if (typeof r.id !== 'number') return;
        const pending = this.pendingFileOp.get(r.id);
        if (!pending) return;
        this.pendingFileOp.delete(r.id);
        clearTimeout(pending.timer);
        if (r.error) pending.reject(new Error(r.error));
        else pending.resolve(r.result);
        return;
      }
      case FrameType.ShareResult: {
        const pending = this.pendingShare.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          const r = frameJson<{ code?: string; expiresAt?: number; error?: string }>(frame);
          if (r.error || !r.code) pending.reject(new Error(r.error ?? 'no code'));
          else pending.resolve({ code: r.code, expiresAt: r.expiresAt ?? 0 });
        } catch {
          pending.reject(new Error('bad share result'));
        }
        return;
      }
      case FrameType.DevicesResult: {
        const pending = this.pendingDevices.shift();
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          pending.resolve(frameJson<{ devices: DeviceInfo[] }>(frame).devices ?? []);
        } catch {
          pending.resolve([]);
        }
        return;
      }
      case FrameType.FileStatResult: {
        const pending = this.takePending(this.pendingFileStat, frame);
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          const r = frameJson<{ stat?: FileStat; error?: string }>(frame);
          if (r.error || !r.stat) pending.reject(new Error(r.error ?? 'no stat'));
          else pending.resolve(r.stat);
        } catch {
          pending.reject(new Error('bad file-stat'));
        }
        return;
      }
      case FrameType.FileChunkData: {
        const pending = this.takePending(this.pendingFileChunk, frame);
        if (!pending) return;
        clearTimeout(pending.timer);
        try {
          const r = frameJson<{ data?: string; error?: string }>(frame);
          if (r.error) pending.reject(new Error(r.error));
          else pending.resolve(r.data ? Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)) : new Uint8Array(0));
        } catch {
          pending.reject(new Error('bad file-chunk'));
        }
        return;
      }
      case FrameType.OpenOk: {
        const entry = this.terminals.get(frame.channel);
        if (entry && !entry.opened) {
          entry.opened = true;
          entry.everOpened = true;
          entry.opts.onStatus('connected');
        }
        return;
      }
      case FrameType.Data: {
        this.terminals.get(frame.channel)?.opts.onData(frame.payload);
        return;
      }
      case FrameType.Bell: {
        this.terminals.get(frame.channel)?.opts.onBell();
        return;
      }
      case FrameType.TerminalState: {
        this.terminals.get(frame.channel)?.opts.onTerminalState?.(parseTerminalState(frame));
        return;
      }
      case FrameType.Close: {
        const entry = this.terminals.get(frame.channel);
        if (!entry) return;
        this.terminals.delete(frame.channel);
        entry.opts.onStatus('closed');
        entry.opts.onEnd({ kind: 'ended' });
        return;
      }
      case FrameType.Error: {
        try {
          const error = frameJson<{ code?: string }>(frame);
          if (error.code === 'revoked' || error.code === 'unauthorized') {
            this.onLink?.('unauthorized');
            this.close();
            return;
          }
        } catch { /* malformed control error */ }
        const entry = this.terminals.get(frame.channel);
        if (!entry) {
          // Ошибка control-канала. Неудачу CREATE отклоняем в ожидающего create()
          // (модалка покажет сообщение); прочие (KILL/RENAME) — молча.
          let err: { code?: string; message?: string } = {};
          try {
            err = frameJson<{ code?: string; message?: string }>(frame);
          } catch {
            /* битый payload — молча */
          }
          if (err.code === 'create-failed') {
            const pending = this.pendingCreate.shift();
            if (pending) {
              clearTimeout(pending.timer);
              pending.reject(new Error(err.message ?? 'create failed'));
            }
          }
          // Отказ ленты сюда не попадает: он приезжает кадром ленты (FeedResult с
          // причиной `forbidden`). Тем же Error гость получает отказ на девять других
          // запросов контрольного канала, и принимать его за ответ ленты нельзя.
          return;
        }
        let message: string | undefined;
        try {
          const err = frameJson<{ code?: string; message?: string }>(frame);
          message = err.message ?? err.code;
        } catch {
          message = undefined;
        }
        this.terminals.delete(frame.channel);
        entry.opts.onStatus('closed');
        entry.opts.onEnd({ kind: 'error', message });
        return;
      }
      default:
        return; // PONG и пр. — игнорируем
    }
  }

  private onClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    this.state = 'closed';
    this.scopeConfirmed = false;
    this.encryptor = undefined;
    this.decryptor = undefined;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    clearTimeout(this.connectTimer);
    for (const pending of [
      ...this.pendingList,
      ...this.pendingCreate,
      ...this.pendingCaffeinate,
      ...this.pendingPushKey,
      ...this.pendingAddresses,

      ...this.pendingShare,
      ...this.pendingDevices,

    ]) {
      clearTimeout(pending.timer);
      pending.reject(new Error('relay disconnected'));
    }
    this.pendingList = [];
    this.pendingCreate = [];
    this.pendingCaffeinate = [];
    this.pendingPushKey = [];
    this.pendingAddresses = [];
    // Обмен возможностями привязан к подключению: следующее объявляется заново —
    // агент мог обновиться, пока нас не было.
    if (this.capsPending) {
      clearTimeout(this.capsPending.timer);
      this.capsPending.reject(new Error('relay disconnected'));
      this.capsPending = undefined;
    }
    this.capsExchange = undefined;
    const feedPending = this.pendingFeed;
    this.pendingFeed = undefined;
    this.feedOwed = []; // ответы прежнего соединения не придут уже никогда
    if (feedPending) {
      clearTimeout(feedPending.timer);
      feedPending.reject(new Error('relay disconnected'));
    }

    this.pendingShare = [];
    this.pendingDevices = [];

    // Все id-очереди (Map) — единообразно.
    for (const map of [
      this.pendingRepo,
      this.pendingFileOp,
      this.pendingChat,
      this.pendingGradle,
      this.pendingDirs,
      this.pendingFilesList,
      this.pendingFileRead,
      this.pendingFileStat,
      this.pendingFileChunk,
    ] as Array<Map<number, { timer: ReturnType<typeof setTimeout>; reject: (e: Error) => void }>>) {
      for (const pending of map.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('relay disconnected'));
      }
      map.clear();
    }
    if (this.stopped) {
      this.onLink?.('closed');
      return;
    }
    for (const entry of this.terminals.values()) {
      entry.opened = false;
      entry.opts.onStatus('reconnecting');
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.onLink?.(this.everStreamed ? 'reconnecting' : 'connecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /** Бросает текущий сокет и сразу запускает реконнект (если не stopped). События
   *  закрытия не ждём: у мёртвого соединения оно приходит через десятки секунд —
   *  браузер сначала пытается закрыть его по-хорошему. */
  private dropSocket(): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.close();
    } catch {
      // уже закрыт — идемпотентно
    }
    this.onClose(ws); // если close() уже вызвал onClose сам, это пустой вызов
  }

  // ── Отправка ──────────────────────────────────────────────────────────────

  /** Ставит кадр в поток (шифрует) или в очередь до установления потока. */
  private sendFrame(frameBytes: Uint8Array): void {
    if (this.state === 'streaming') this.sendEncrypted(frameBytes);
    else this.outbox.push(frameBytes);
  }

  private sendEncrypted(frameBytes: Uint8Array): void {
    if (!this.encryptor || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    // Клиент шлёт ЧИСТЫЕ байты — relay сам добавит [connId] в сторону агента.
    this.ws.send(this.encryptor.push(frameBytes));
  }

  /** Plaintext-кадр хендшейка (hello / hello-fin) — до установления потоков. */
  private sendRaw(frameBytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(frameBytes);
  }

  private send(obj: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  // ── Transport API ───────────────────────────────────────────────────────────

  list(): Promise<SessionInfo[]> {
    // Поток ещё не установлен (хендшейк/реконнект в процессе) — отказываем сразу,
    // не копим LIST в outbox и не ждём LIST_TIMEOUT_MS: дашборд поллит раз в 3с,
    // и во время обрыва relay каждый такой LIST иначе завис бы в очереди.
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<SessionInfo[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingList = this.pendingList.filter((p) => p.timer !== timer);
        reject(new Error('list timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingList.push({ resolve, reject, timer });
      this.sendFrame(encodeFrame({ type: FrameType.List, channel: CONTROL_CHANNEL, payload: new Uint8Array(0) }));
    });
  }

  create(req: CreateSessionInput): Promise<string> {
    if (this.stopped) return Promise.reject(new Error('relay closed'));
    // Дожидаемся CreateOk (или Error(create-failed)) от агента: создание не мгновенно,
    // а навигация модалки должна уйти на уже существующую сессию (паритет с LAN, где
    // POST ждёт реального tmux new-session). Резолвимся фактическим именем из CreateOk.
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCreate = this.pendingCreate.filter((p) => p.timer !== timer);
        reject(new Error('create timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingCreate.push({ name: req.name, resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Create, CONTROL_CHANNEL, req));
    });
  }

  kill(name: string): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('relay closed'));
    this.sendFrame(jsonFrame(FrameType.Kill, CONTROL_CHANNEL, { session: name }));
    return Promise.resolve();
  }

  rename(from: string, to: string): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('relay closed'));
    // Агент не подтверждает RENAME — отправляем и полагаемся на последующий poll.
    this.sendFrame(jsonFrame(FrameType.RenameSession, CONTROL_CHANNEL, { from, to }));
    return Promise.resolve();
  }

  dirs(): Promise<DirGroup[]> {
    // Каталоги под корнями — через E2E-канал агента (как LIST), чтобы модалка
    // создания давала выбор из списка и в relay-режиме, а не ручной ввод.
    if (!this.isStreaming) return Promise.resolve([]);
    const id = ++this.fileReqId;
    return new Promise<DirGroup[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDirs.delete(id);
        reject(new Error('dirs timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingDirs.set(id, { resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Dirs, CONTROL_CHANNEL, { id }));
    });
  }

  workbench(request: WorkbenchRequest): Promise<WorkbenchResult> {
    return this.chatCall<WorkbenchResult>(FrameType.Workbench, 'workbench', { ...request }, 60_000);
  }

  repo<T = unknown>(action: string, params: Record<string, unknown>): Promise<T> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.repoReqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRepo.delete(id);
        reject(new Error('repo timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingRepo.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Repo, CONTROL_CHANNEL, { id, action, ...params }));
    });
  }

  fileOp<T = unknown>(action: string, params: Record<string, unknown>): Promise<T> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.fileOpReqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFileOp.delete(id);
        reject(new Error('file-op timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingFileOp.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendFrame(jsonFrame(FrameType.FileOp, CONTROL_CHANNEL, { id, action, ...params }));
    });
  }

  /** Запрос чата: кадр с id, ответ тем же id, срок — LIST_TIMEOUT_MS (у действия свой).
   *  Тело ответа приходит без id — это уже готовый результат (значение, в том числе отказ). */
  private chatCall<T>(
    type: FrameType,
    label: string,
    payload: Record<string, unknown>,
    timeoutMs = LIST_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.chatReqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingChat.delete(id);
        reject(new Error(`${label} timeout`));
      }, timeoutMs);
      this.pendingChat.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendFrame(jsonFrame(type, CONTROL_CHANNEL, { id, ...payload }));
    });
  }

  voice(request: VoiceRequest): Promise<VoiceResult> {
    return this.chatCall<VoiceResult>(FrameType.Voice, 'voice', { ...request }, request.op === 'finish' ? 55_000 : LIST_TIMEOUT_MS);
  }

  live(session: string): Promise<LiveResult> {
    return this.chatCall<LiveResult>(FrameType.Live, 'live', { session });
  }

  act(session: string, action: ChatAction): Promise<ActResult> {
    return this.chatCall<ActResult>(FrameType.Act, 'act', { session, action }, ACT_TIMEOUT_MS);
  }

  commands(session: string, opts: { verify?: boolean } = {}): Promise<CommandsResult> {
    // Сверка листает список агента клавишами (до 12 с) — срок у неё тот же, что у действия.
    return opts.verify === true
      ? this.chatCall<CommandsResult>(FrameType.Commands, 'commands', { session, verify: true }, ACT_TIMEOUT_MS)
      : this.chatCall<CommandsResult>(FrameType.Commands, 'commands', { session });
  }

  gradle<T = unknown>(action: string, params: Record<string, unknown>): Promise<T> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.gradleReqId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingGradle.delete(id);
        reject(new Error('gradle timeout'));
      }, GRADLE_TIMEOUT_MS);
      this.pendingGradle.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Gradle, CONTROL_CHANNEL, { id, action, ...params }));
    });
  }

  filesList(root: string, subpath: string): Promise<FileEntry[]> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.fileReqId;
    return new Promise<FileEntry[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFilesList.delete(id);
        reject(new Error('files-list timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingFilesList.set(id, { resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.FilesList, CONTROL_CHANNEL, { id, root, path: subpath }));
    });
  }

  fileRead(root: string, subpath: string): Promise<FileContent> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.fileReqId;
    return new Promise<FileContent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFileRead.delete(id);
        reject(new Error('file-read timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingFileRead.set(id, { resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.FileRead, CONTROL_CHANNEL, { id, root, path: subpath }));
    });
  }

  fileStat(root: string, subpath: string): Promise<FileStat> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.fileReqId;
    return new Promise<FileStat>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFileStat.delete(id);
        reject(new Error('file-stat timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingFileStat.set(id, { resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.FileStat, CONTROL_CHANNEL, { id, root, path: subpath }));
    });
  }

  /** Загрузка кусками через E2E: у relay нет HTTP-эндпоинта, а лимит WS-сообщения
   *  (16 МБ) не даёт слать файл целиком. Куски идут последовательно, чтобы агент
   *  дописывал их в правильном порядке; последний помечен `last`. */
  async uploadFile(root: string, subpath: string, file: File, onProgress?: (frac: number) => void): Promise<void> {
    const CHUNK = 256 * 1024;
    let offset = 0;
    onProgress?.(0);
    // Пустой файл — один пустой кусок, иначе агент не создаст его вовсе.
    do {
      const slice = file.slice(offset, offset + CHUNK);
      const buf = new Uint8Array(await slice.arrayBuffer());
      const last = offset + buf.length >= file.size;
      await this.fileOp('upload-chunk', {
        root,
        path: subpath,
        offset,
        last,
        data: b64(buf),
      });
      offset += buf.length;
      onProgress?.(file.size === 0 ? 1 : Math.min(1, offset / file.size));
    } while (offset < file.size);
  }

  /** Картинка из буфера — теми же кусками, что загрузка файла; путь на хосте приходит
   *  ответом на последний кусок. */
  pasteImage(blob: Blob): Promise<string> {
    return this.pasteBlob(blob);
  }

  /** Любой файл — тем же путём; имя едет с каждым куском (агенту нужно только расширение). */
  pasteFile(blob: Blob, name: string): Promise<string> {
    return this.pasteBlob(blob, name);
  }

  /** Картинка по пути — кусками действием `image` кадра FileOp (своего кадра нет). Тип и
   *  размер называет агент с каждым куском; больше 20 МиБ не собираем, что бы он ни назвал. */
  async image(session: string, path: string): Promise<Blob> {
    const CHUNK = 256 * 1024;
    const MAX = 20 * 1024 * 1024;
    const parts: BlobPart[] = [];
    let offset = 0;
    let mime = '';
    for (;;) {
      const res = await this.fileOp<{ mime?: unknown; size?: unknown; data?: unknown; eof?: unknown } | undefined>('image', {
        session,
        path,
        offset,
        len: CHUNK,
      });
      if (!res || typeof res.mime !== 'string' || typeof res.data !== 'string' || typeof res.size !== 'number') {
        throw new Error('agent returned no image');
      }
      if (res.size > MAX) throw new Error('image is too large');
      const bytes = unb64(res.data);
      mime ||= res.mime;
      offset += bytes.length;
      if (offset > MAX) throw new Error('image is too large');
      parts.push(bytes as BlobPart);
      if (res.eof === true || bytes.length === 0) break;
    }
    return new Blob(parts, { type: mime });
  }

  private async pasteBlob(blob: Blob, name?: string): Promise<string> {
    const CHUNK = 256 * 1024;
    const upload = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.padEnd(12, '0');
    let offset = 0;
    for (;;) {
      const buf = new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer());
      const last = offset + buf.length >= blob.size;
      const res = await this.fileOp<{ path?: string } | undefined>('paste-chunk', {
        upload,
        type: blob.type,
        ...(name ? { name } : {}),
        offset,
        last,
        data: b64(buf),
      });
      offset += buf.length;
      if (!last) continue;
      if (typeof res?.path !== 'string') throw new Error('agent returned no path');
      return res.path;
    }
  }

  /** У relay нет HTTP — прямого URL нет, тянем через fileBlob (чанки). */
  downloadUrl(): string | null {
    return null;
  }

  /** Собирает файл в Blob чанками через E2E-канал (blob-стриминг). Транзиентный
   *  таймаут/обрыв relay не рвёт всю загрузку: тот же offset докачивается с бэкоффом
   *  (чанки адресуются по offset — естественная докачка). */
  async fileBlob(root: string, subpath: string, onProgress?: (frac: number) => void): Promise<Blob> {
    const stat = await this.fileStat(root, subpath);
    const CHUNK = 256 * 1024;
    const CHUNK_TIMEOUT_MS = 20_000; // чанк крупнее LIST-запроса — таймаут щедрее
    const RETRIES = 4;
    const parts: BlobPart[] = [];
    let offset = 0;
    while (offset < stat.size) {
      const len = Math.min(CHUNK, stat.size - offset);
      let chunk: Uint8Array | undefined;
      for (let attempt = 0; ; attempt++) {
        if (this.stopped) throw new Error('relay closed');
        try {
          chunk = await this.requestChunk(root, subpath, offset, len, CHUNK_TIMEOUT_MS);
          break;
        } catch (err) {
          if (attempt >= RETRIES) throw err; // исчерпали попытки — пробрасываем ошибку
          await this.sleep(Math.min(1000 * (attempt + 1), 3000)); // бэкофф: ждём восстановления потока
        }
      }
      if (chunk.length === 0) break;
      // TS 5.7 типизирует Uint8Array как Uint8Array<ArrayBufferLike>, а BlobPart ждёт
      // ArrayBuffer; в рантайме Uint8Array — валидный BlobPart, каст точечный и безопасный.
      parts.push(chunk as BlobPart);
      offset += chunk.length;
      onProgress?.(stat.size ? offset / stat.size : 1);
    }
    return new Blob(parts, { type: stat.mime });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  private requestChunk(
    root: string,
    subpath: string,
    offset: number,
    len: number,
    timeoutMs = LIST_TIMEOUT_MS,
  ): Promise<Uint8Array> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    const id = ++this.fileReqId;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingFileChunk.delete(id);
        reject(new Error('file-chunk timeout'));
      }, timeoutMs);
      this.pendingFileChunk.set(id, { resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.FileChunk, CONTROL_CHANNEL, { id, root, path: subpath, offset, len }));
    });
  }

  share(scope?: DeviceScope): Promise<ShareInfo> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<ShareInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingShare = this.pendingShare.filter((p) => p.timer !== timer);
        reject(new Error('share timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingShare.push({ resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Share, CONTROL_CHANNEL, scope ? { scope } : {}));
    });
  }

  devices(): Promise<DeviceInfo[]> {
    return this.requestDevices(encodeFrame({ type: FrameType.Devices, channel: CONTROL_CHANNEL, payload: new Uint8Array(0) }));
  }

  revoke(fingerprint: string): Promise<void> {
    return this.requestDevices(jsonFrame(FrameType.Revoke, CONTROL_CHANNEL, { fingerprint })).then(() => undefined);
  }

  /** Devices/Revoke — оба ждут DevicesResult (обновлённый список). */
  private requestDevices(frameBytes: Uint8Array): Promise<DeviceInfo[]> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<DeviceInfo[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDevices = this.pendingDevices.filter((p) => p.timer !== timer);
        reject(new Error('devices timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingDevices.push({ resolve, reject, timer });
      this.sendFrame(frameBytes);
    });
  }

  caffeinate(): Promise<CaffeinateState> {
    return this.requestCaffeinate({});
  }

  setCaffeinate(active: boolean): Promise<CaffeinateState> {
    return this.requestCaffeinate({ active });
  }

  setLidAwake(on: boolean): Promise<CaffeinateState> {
    return this.requestCaffeinate({ lid: on });
  }

  /** Пустой запрос — состояние; `{active}` — установка. Ждёт CAFFEINATE_RESULT. */
  private requestCaffeinate(req: { active?: boolean; lid?: boolean }): Promise<CaffeinateState> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<CaffeinateState>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCaffeinate = this.pendingCaffeinate.filter((p) => p.timer !== timer);
        reject(new Error('caffeinate timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingCaffeinate.push({ resolve, reject, timer });
      this.sendFrame(jsonFrame(FrameType.Caffeinate, CONTROL_CHANNEL, req));
    });
  }

  vapidKey(): Promise<string> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPushKey = this.pendingPushKey.filter((p) => p.timer !== timer);
        reject(new Error('vapid-key timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingPushKey.push({ resolve, reject, timer });
      this.sendFrame(encodeFrame({ type: FrameType.PushKey, channel: CONTROL_CHANNEL, payload: new Uint8Array(0) }));
    });
  }

  /** Адреса прямого доступа к агенту (минуя relay) — их сообщает сам агент, потому
   *  что браузер не может найти его в локальной сети. Гостю агент отдаёт пустой список. */
  addresses(): Promise<string[]> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAddresses = this.pendingAddresses.filter((p) => p.timer !== timer);
        reject(new Error('addresses timeout'));
      }, LIST_TIMEOUT_MS);
      this.pendingAddresses.push({ resolve, reject, timer });
      this.sendFrame(encodeFrame({ type: FrameType.Addresses, channel: CONTROL_CHANNEL, payload: new Uint8Array(0) }));
    });
  }

  /** Объявление возможностей (ADR 0018): называем свои имена и ждём ответа агента.
   *  Агент, который кадра не знает, молчит — через CAPS_TIMEOUT_MS отвечаем пустым
   *  списком сами: молчание это «не умеет», а не сбой. */
  capabilities(caps: string[]): Promise<string[]> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    if (this.capsExchange) return this.capsExchange;
    this.capsExchange = new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.capsPending = undefined;
        resolve([]);
      }, CAPS_TIMEOUT_MS);
      this.capsPending = { resolve, reject, timer };
      this.sendFrame(jsonFrame(FrameType.Capabilities, CONTROL_CHANNEL, { caps }));
    });
    return this.capsExchange;
  }

  /** Страница ленты кадром Feed; ответ — FeedResult тем же телом, что отдаёт
   *  `GET /api/feed`, поэтому разбирать его нечем: он и есть результат. */
  feed(session: string, opts: FeedOptions = {}): Promise<FeedResult> {
    return this.feedFrame<FeedResult>(feedQuery(session, opts));
  }

  /** Вложение: ограниченный кусок в общей очереди ленты. */
  feedAsset(session: string, cursor: string, index: number, offset = 0): Promise<import('@termhub/protocol/rich').AssetChunkResult> {
    return this.feedFrame(feedQuery(session, { asset: cursor, index, offset }));
  }

  /** Подробности действия: тот же кадр и та же очередь «один в полёте», что у страницы —
   *  ответ тоже приезжает кадром FeedResult без id, а долг по таймауту общий. */
  feedDetail(session: string, cursor: string): Promise<DetailResult> {
    return this.feedFrame<DetailResult>(feedQuery(session, { detail: cursor }));
  }

  private feedFrame<T>(query: Record<string, string | number>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const send = (): void => {
        if (!this.isStreaming) {
          reject(new Error('relay not streaming'));
          this.startNextFeed();
          return;
        }
        const timer = setTimeout(() => {
          this.pendingFeed = undefined;
          this.feedOwed.push(monotonicNow() + FEED_STALE_MS);
          reject(new Error('feed timeout'));
          this.startNextFeed();
        }, LIST_TIMEOUT_MS);
        this.pendingFeed = {
          resolve: (result): void => {
            resolve(result as T);
            this.startNextFeed();
          },
          reject: (err): void => {
            reject(err);
            this.startNextFeed();
          },
          timer,
        };
        this.sendFrame(jsonFrame(FrameType.Feed, CONTROL_CHANNEL, query));
      };
      // Очередь не обгоняют: пока в полёте запрос или кто-то ждёт в очереди — в хвост.
      if (this.pendingFeed || this.feedQueue.length > 0) this.feedQueue.push(send);
      else send();
    });
  }

  /** Отпускает следующий запрос ленты: очередь двигает только закрытие предыдущего. */
  private startNextFeed(): void {
    this.feedQueue.shift()?.();
  }

  /** Этот ответ предназначен запросу, который уже сдался по таймауту? Просроченные
   *  долги по пути забываются: ответ, которого не будет никогда, чужой не съедает. */
  private takeOwedFeedReply(): boolean {
    const now = monotonicNow();
    while (this.feedOwed.length > 0 && this.feedOwed[0]! <= now) this.feedOwed.shift();
    return this.feedOwed.shift() !== undefined;
  }

  subscribePush(subscription: unknown): Promise<void> {
    if (!this.isStreaming) return Promise.reject(new Error('relay not streaming'));
    // Агент не подтверждает подписку — отправляем и полагаемся на best-effort.
    this.sendFrame(jsonFrame(FrameType.PushSubscribe, CONTROL_CHANNEL, { subscription }));
    return Promise.resolve();
  }

  openTerm(session: string, opts: TermChannelOpts): TermChannel {
    const channel = this.nextChannel++;
    const entry: TermEntry = { channel, session, opts, opened: false };
    this.terminals.set(channel, entry);
    // OPEN шлём сразу только если поток уже установлен; иначе терминал откроет
    // onStreamReady — так закрытие до установления потока не оставит «висячий» OPEN.
    if (this.state === 'streaming') this.sendEncrypted(jsonFrame(FrameType.Open, channel, openPayload(entry)));
    return {
      write: (bytes: Uint8Array): void => this.sendFrame(encodeFrame({ type: FrameType.Data, channel, payload: bytes })),
      resize: (cols: number, rows: number, claim?: boolean): void =>
        this.sendFrame(jsonFrame(FrameType.Resize, channel, resizePayload(cols, rows, undefined, opts.passive ? false : claim))),
      close: (): void => {
        if (this.terminals.delete(channel) && this.state === 'streaming')
          this.sendFrame(jsonFrame(FrameType.Close, channel, {}));
      },
    };
  }

  close(): void {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onVisible);
    window.removeEventListener('pageshow', this.onVisible);
    clearInterval(this.heartbeat);
    clearTimeout(this.probeTimer);
    clearTimeout(this.connectTimer);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    for (const pending of this.pendingList) {
      clearTimeout(pending.timer);
      pending.reject(new Error('relay closed'));
    }
    this.pendingList = [];
    this.terminals.clear();
    const ws = this.ws;
    if (ws) {
      this.onClose(ws);
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // уже закрыт — идемпотентно
      }
    }
    this.state = 'closed';
    this.scopeConfirmed = false;
    this.encryptor = undefined;
    this.decryptor = undefined;
  }
}

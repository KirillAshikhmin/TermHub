// Wire-формат: фрейм = [type:u8][channel:u16 BE][payload:bytes], один фрейм — одно WS-сообщение.

export enum FrameType {
  Data = 0,
  Resize = 1,
  Open = 2,
  OpenOk = 3,
  Close = 4,
  List = 5,
  ListResult = 6,
  Bell = 7,
  Ping = 8,
  Pong = 9,
  Error = 10,
  Create = 11,
  Kill = 12,
  Caffeinate = 13,
  CaffeinateResult = 14,
  PushKey = 15,
  PushKeyResult = 16,
  PushSubscribe = 17,
  Dirs = 18,
  DirsResult = 19,
  FilesList = 20,
  FilesListResult = 21,
  FileRead = 22,
  FileReadResult = 23,
  Share = 24,
  ShareResult = 25,
  Devices = 26,
  DevicesResult = 27,
  Revoke = 28,
  FileStat = 29,
  FileStatResult = 30,
  FileChunk = 31,
  FileChunkData = 32,
  Repo = 33,
  RepoResult = 34,
  FileOp = 35,
  FileOpResult = 36,
  RenameSession = 37,
  CreateOk = 38,
  /** Запрос адресов, по которым агент доступен напрямую (минуя relay). */
  Addresses = 39,
  AddressesResult = 40,
  /** Вкладка Gradle: один фрейм на все экшены (набор — тип `GradleAction` ниже). */
  Gradle = 41,
  GradleResult = 42,
  /** Состояние терминала на агенте: каким способом он подключён и не ушло ли
   *  приложение в альтернативный экран. Кадр односторонний — только агенту клиенту. */
  TerminalState = 43,
  /** Объявление возможностей (ADR 0018): клиент называет имена того, что понимает,
   *  агент отвечает своими, дальше стороны работают по пересечению. Payload обоих —
   *  `{caps: string[]}`. Агент, который кадра не знает, молчит: клиент ждёт 2 с и
   *  считает, что возможностей нет — надстройка просто не включается. */
  Capabilities = 44,
  CapabilitiesResult = 45,
  /** Лента агента: клиент просит страницу беседы по ИМЕНИ сессии (`{session, limit?,
   *  before?, after?, around?}`), агент отвечает страницей — тем же телом, что отдаёт
   *  `GET /api/feed`. Кадр только читает: ни ввода в сессию, ни адресации файлом. */
  Feed = 46,
  FeedResult = 47,
  /** Чат: живое состояние экрана агента в панели сессии. Запрос `{id, session}`,
   *  ответ `{id, ...LiveResult}` (формы — `@termhub/protocol/chat`). Только чтение. */
  Live = 48,
  LiveResult = 49,
  /** Чат: действие человека — запрос, ответ на вопрос, остановка, режим, модель.
   *  Запрос `{id, session, action}`, ответ `{id, ...ActResult}`. Требует права ввода. */
  Act = 50,
  ActResult = 51,
  /** Чат: команды агента для подсказок по «/». Запрос `{id, session}`,
   *  ответ `{id, ...CommandsResult}`. */
  Commands = 52,
  CommandsResult = 53,
  Workbench = 54,
  WorkbenchResult = 55,
  Voice = 56,
  VoiceResult = 57,
}

/** Каким способом агент подключён к tmux-сессии: control mode (`tmux -CC`) или
 *  прежний `tmux attach`. Решение принимается один раз при открытии терминала. */
export type TerminalMode = 'control' | 'attach';

/** Payload кадра `TerminalState`. Поля независимы: приходит то, что стало известно,
 *  поэтому клиент обновляет только пришедшее и не считает отсутствие поля выключением. */
export interface TerminalState {
  mode?: TerminalMode;
  /** Приложение в активной панели ушло в альтернативный экран — истории у него нет. */
  altScreen?: boolean;
  /** Размер активной панели (control mode): экран клиента обязан быть этого размера, даже
   *  если просил другой, — окно сессии может держать другой клиент tmux. */
  cols?: number;
  rows?: number;
}

export interface Frame {
  type: FrameType;
  channel: number;
  payload: Uint8Array;
}

export interface SessionInfo {
  name: string;
  path: string;
  command: string;
  activityTs: number;
  attached: number;
  /** В панели виден активный таймер Codex. Отсутствие поля не означает простой. */
  working?: boolean;
  /** Звонок: BEL в сессии ИЛИ Claude ждёт реакции (✳ в заголовке) — аналог звонка. */
  bell: boolean;
  /** Заголовок активной панели (tmux pane_title). Claude Code кодирует состояние:
   *  брайлевый спиннер (⠂/⠐/…) = работает, ✳ = ждёт реакции. Веб выводит индикатор
   *  активности из него; не-Claude сессии — fallback по activityTs. */
  title: string;
}

/** Элемент листинга директории для файлового браузера. */
export interface FileEntry {
  name: string;
  kind: 'dir' | 'file';
  size: number;
  /** mtime в мс (Unix epoch). */
  mtime: number;
  hidden: boolean;
}

/** Содержимое файла для просмотра. `data`: для text — UTF-8 строка, для image/binary — base64.
 *  `truncated` — файл превысил лимит инлайн-просмотра (data пуст, только скачивание). */
export interface FileContent {
  kind: 'text' | 'image' | 'binary';
  mime: string;
  data: string;
  size: number;
  truncated: boolean;
}

/** Полные метаданные файла/папки (для «Свойства»). Времена — мс (Unix epoch). */
export interface FileInfo {
  name: string;
  /** Абсолютный путь. */
  path: string;
  kind: 'dir' | 'file' | 'other';
  size: number;
  mtime: number;
  /** Изменение метаданных (ctime). */
  ctime: number;
  /** Создание (birthtime). */
  birthtime: number;
  atime: number;
  /** Права в виде rwxr-xr-x. */
  mode: string;
}

/** Система контроля версий, определённая в папке. */
export type VcsKind = 'git' | 'svn' | 'hg';

/** Строка лога — один коммит (метаданные без диффа). */
export interface RepoCommitRef {
  /** Полный идентификатор ревизии (git — hash, svn — номер, hg — node). */
  rev: string;
  /** Краткий id для показа. */
  short: string;
  author: string;
  /** Дата коммита, Unix epoch, мс. */
  date: number;
  /** Первая строка сообщения. */
  subject: string;
  /** Родительские ревизии. Два и больше — это слияние; по ним рисуется граф.
   *  Пусто у систем, где родителей не запрашиваем (svn) — тогда лента линейная. */
  parents?: string[];
  /** Метки, указывающие на коммит: имена веток и тегов (git — из %D, без «HEAD ->»). */
  refs?: string[];
}

/** Изменённый файл: путь + односимвольный статус (M/A/D/R/C/?). */
export interface RepoFileChange {
  path: string;
  status: string;
}

/** Ответ на «лог»: тип VCS, текущая ревизия (HEAD) и список коммитов (vcs=null — не
 *  репозиторий). `head` — на каком коммите сейчас рабочая копия (для подсветки). */
export interface RepoLog {
  vcs: VcsKind | null;
  head: string;
  commits: RepoCommitRef[];
  /** Текущая ветка — лог идёт по всем веткам сразу, и без этого непонятно, где ты. */
  branch?: string;
  /** Насколько текущая ветка впереди/позади своего upstream (git). null — upstream нет. */
  ahead?: number | null;
  behind?: number | null;
}

/** Детали коммита: метаданные, полное сообщение, список изменённых файлов. */
export interface RepoCommitDetail {
  rev: string;
  short: string;
  author: string;
  date: number;
  message: string;
  files: RepoFileChange[];
}

/** Незавершённая операция репозитория: пока она не `clean`, обычная работа
 *  (коммит, смена ветки) заблокирована до разрешения или отмены. */
export type RepoOpState = 'clean' | 'merging' | 'rebasing';

/** Рабочие изменения (для диалога коммита). */
export interface RepoStatus {
  vcs: VcsKind | null;
  files: RepoFileChange[];
  /** Состояние незавершённой операции (git); отсутствует у hg/svn. */
  state?: RepoOpState;
  /** Файлы с неразрешённым конфликтом. */
  conflicts?: string[];
}

/** Как тянуть изменения: `ff` — только перемотка (ничего не переписывает),
 *  `merge` — слиянием, `rebase` — перебазированием. */
export type PullStrategy = 'ff' | 'merge' | 'rebase';

export interface PullOpts {
  /** Ветка-источник; пусто — upstream текущей ветки. */
  branch?: string;
  strategy?: PullStrategy;
}

/** Элемент списка отложенных изменений (git stash). */
export interface RepoStashEntry {
  /** Ссылка вида `stash@{0}`. */
  ref: string;
  date: number;
  subject: string;
}

/** Ветки репозитория: текущая + список (git — локальные+удалённые по коротким именам;
 *  hg — именованные ветки; svn — best-effort по layout). */
export interface RepoBranches {
  vcs: VcsKind | null;
  current: string;
  branches: string[];
}

/** Экшены вкладки Gradle: один фрейм (`Gradle`) на все, различаются полем `action`.
 *  Набор — часть контракта, а не перечисление в комментарии: обе стороны сверяются с ним. */
export type GradleAction = 'detect' | 'tasks' | 'configs' | 'run' | 'stop' | 'status';

/** Gradle-проект, найденный в корне сессии (null — папка не Gradle-проект). */
export interface GradleProject {
  /** Корень проекта (= корень сессии). */
  dir: string;
  /** Есть ли ./gradlew (исполняемый). */
  wrapper: boolean;
  /** Найденные маркеры: settings.gradle[.kts] / build.gradle[.kts] / gradlew. */
  markers: string[];
}

/** Одна таска из вывода `gradle tasks --all`. */
export interface GradleTask {
  /** Полное имя: `:app:assembleDebug` или `assemble` для корневого проекта. */
  name: string;
  /** Проект-владелец: ':' для корневого, ':app' и т.п. для подпроекта. */
  project: string;
  /** Группа из вывода `tasks --all` («Build tasks», «Other tasks», …); '' → «Other tasks». */
  group: string;
  description: string;
}

export interface GradleTasks {
  tasks: GradleTask[];
  /** Порядок групп в том виде, в каком их напечатал Gradle («Other tasks» — последней). */
  groupOrder: string[];
  /** Когда список получен (мс epoch) — для «Обновить». */
  fetchedAt: number;
}

/** Откуда прочитана конфигурация запуска — три источника §5, по убыванию старшинства. */
export type GradleRunConfigSource = '.run' | 'runConfigurations' | 'workspace';

/** Конфигурация запуска Gradle, прочитанная из XML проекта (IDEA). */
export interface GradleRunConfig {
  name: string;
  /** Таски в порядке из XML. */
  tasks: string[];
  /** scriptParameters как одна строка (может быть пустой). */
  args: string;
  /** Рабочая папка запуска (абсолютная, внутри корня сессии). */
  dir: string;
  source: GradleRunConfigSource;
}

export type GradleRunPhase = 'idle' | 'running' | 'finished';

/** Состояние сборки в сборочной tmux-сессии. */
export interface GradleRunState {
  phase: GradleRunPhase;
  /** Имя сборочной tmux-сессии (для openTerm); null — её нет. */
  session: string | null;
  /** Что запущено сейчас/последним. */
  command: string | null;
  startedAt: number | null;
}

/** Запрос на запуск сборки. */
export interface GradleRunRequest {
  session: string;
  tasks: string[];
  args: string[];
  /** Подпапка запуска относительно корня сессии; '' — корень. */
  subdir: string;
}

const HEADER_SIZE = 3;

export function encodeFrame(f: Frame): Uint8Array {
  if (f.channel < 0 || f.channel > 0xffff) throw new RangeError(`channel out of range 0..65535: ${f.channel}`);
  const buf = new Uint8Array(HEADER_SIZE + f.payload.length);
  buf[0] = f.type;
  buf[1] = (f.channel >>> 8) & 0xff;
  buf[2] = f.channel & 0xff;
  buf.set(f.payload, HEADER_SIZE);
  return buf;
}

/**
 * Декодирует заголовок + payload. `type`-байт НЕ валидируется против enum
 * `FrameType` (0..12): значение 13..255 форвардится как есть — фрейм может
 * прийти от более новой версии протокола. Верхний слой обязан обрабатывать
 * неизвестный `type` (`default`/`else` в своём switch), а не полагаться на то,
 * что каст в `FrameType` гарантирует принадлежность enum'у.
 */
export function decodeFrame(buf: Uint8Array): Frame {
  if (buf.length < HEADER_SIZE) throw new Error(`Frame too short: ${buf.length} bytes, need at least ${HEADER_SIZE}`);
  return {
    type: buf[0] as FrameType,
    channel: (buf[1] << 8) | buf[2],
    payload: buf.subarray(HEADER_SIZE),
  };
}

export function jsonFrame(type: FrameType, channel: number, obj: unknown): Uint8Array {
  return encodeFrame({ type, channel, payload: new TextEncoder().encode(JSON.stringify(obj)) });
}

/**
 * Декодирует payload фрейма как JSON. Бросает `Error` с внятным сообщением на
 * невалидном JSON (например, битый payload от недоверенного источника) — это
 * документированное поведение, вызывающий обязан обернуть в try/catch.
 */
export function frameJson<T>(f: Frame): T {
  try {
    return JSON.parse(new TextDecoder().decode(f.payload)) as T;
  } catch {
    throw new Error('невалидный JSON во фрейме');
  }
}

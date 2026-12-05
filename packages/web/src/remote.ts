import { purgeRestoredLayout } from './workbench-layout';
import { reconcileOfflineScope } from './offline-scope';
import { offlineStore } from './offline-store';
import { purgeDraftSource } from './draft-store';
import { b64 } from './b64';
// Оркестратор remote-режима (relay): выбор известного агента, пейринг по коду и
// маршрутизация экранов поверх RelayTransport. Грузится ЛЕНИВО (динамический
// import из main.ts) — вся крипто (libsodium) и relay-код живут в отдельном
// чанке, LAN-бандл их не тянет.

import { initCrypto } from '@termhub/protocol';
import type { Identity } from '@termhub/protocol';

import { forgetCaps, negotiateCaps } from './capabilities';
import { mountDashboard } from './dashboard';
import { mountFeed } from './feed';
import { mountFiles } from './files';
import { mountGradle } from './gradle';
import { mountRepo } from './repo';
import { t } from './i18n';
import { addAgent, listAgents, loadClientName, loadIdentity, removeAgent, saveAgentLocalUrls } from './keys';
import type { KnownAgent } from './keys';
import { mountPairing } from './pairing';
import { RelayTransport } from './relay-transport';
import { setRelayTransportHint } from './relay-socket';
import type { LinkStatus } from './relay-transport';
import type { Transport } from './transport';
import { openTerminal } from './term';
import { iconButton, renderHeader, setServerPicker, svgIcon, toast } from './ui';
import { openServersModal } from './servers';

/** Роут, распознанный роутером main.ts. */
export type RemoteRoute =
  | { name: 'offline' }
  | { name: 'projects' }
  | { name: 'project'; projectId: string }
  | { name: 'login' }
  | { name: 'dashboard' }
  | { name: 'term'; session: string }
  | { name: 'files' }
  | { name: 'sfiles'; session: string }
  | { name: 'srepo'; session: string }
  | { name: 'sgradle'; session: string }
  | { name: 'sfeed'; session: string }
  | { name: 'split'; sessions: string[] }
  | { name: 'diag' }
  | { name: 'pair' };

/** Контроллер remote-режима: рендер экрана по роуту + удержание relay-транспорта. */
export interface RemoteController {
  render(root: HTMLElement, route: RemoteRoute): () => void;
  /** Активный транспорт (или null, если ещё не подключён) — для рабочего пространства. */
  activeTransport(): Transport | null;
}

/** Ключ отметки о самообновлении (sessionStorage: живёт в пределах вкладки). */
const RELOAD_MARK_KEY = 'termhub.updateReloadAt';
/** Не чаще одной автоперезагрузки за этот интервал — заслон от цикла перезагрузок,
 *  если новый бандл почему-то не доехал (кэш прокси, офлайн, сломанный деплой). */
const RELOAD_COOLDOWN_MS = 10 * 60 * 1000;

/** Перезагружает страницу ради свежего бандла. false — недавно уже перезагружались,
 *  повтор не поможет и лишь скроет проблему от пользователя. */
function reloadForUpdate(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_MARK_KEY) ?? 0);
    if (Number.isFinite(last) && Date.now() - last < RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(RELOAD_MARK_KEY, String(Date.now()));
  } catch {
    return false; // sessionStorage недоступен — молча крутить перезагрузки нельзя
  }
  location.reload();
  return true;
}

function relayWsUrl(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/relay`;
}

/** Инициализирует крипто/ключи и возвращает контроллер remote-режима. */
export async function createRemote(opts: { rerender: () => void; transport?: unknown }): Promise<RemoteController> {
  setRelayTransportHint(opts.transport);
  await initCrypto();
  const identity: Identity = await loadIdentity();
  const clientName = await loadClientName();
  const wsUrl = relayWsUrl();

  let agents: KnownAgent[] = await listAgents();
  let transport: RelayTransport | null = null;
  let activeAgentId: string | null = null;
  // Первый выход текущего транспорта в online уже случился — влияет на онлайн-хук
  // (см. onLink): пересобираем экран только на ПЕРВЫЙ online, реконнекты не трогаем.
  let firstOnlineDone = false;

  const dropTransport = (): void => {
    forgetCaps(); // пересечение принадлежало прежнему агенту
    transport?.close();
    transport = null;
    activeAgentId = null;
    firstOnlineDone = false;
  };

  const onLink = (status: LinkStatus): void => {
    // Агент отверг устройство (пейринг отозван) — назад к выбору с пояснением.
    if (status === 'unauthorized') {
      if (transport) {
        const source = { origin: location.origin, storageKey: transport.storageKey };
        purgeRestoredLayout(source);
        purgeDraftSource(source); void offlineStore.purgeSource(source).catch(() => undefined);
      }
      toast(t('remote.unauthorized'), 'error');
      dropTransport();
      opts.rerender();
      return;
    }
    // Версии протокола разошлись: этот бандл и агент собраны из разного кода.
    // index.html раздаётся по network-first, поэтому обычная перезагрузка забирает
    // свежий бандл. Делаем её сами — иначе установленный PWA залипает навсегда, ведь
    // навигации в нём не происходит. Перезагрузка ограничена по частоте (см. ниже):
    // если она не помогла, второй круг только скроет проблему.
    if (status === 'outdated') {
      dropTransport();
      if (reloadForUpdate()) return;
      toast(t('remote.outdated'), 'error');
      opts.rerender();
      return;
    }
    // Поток впервые установлен: пересобираем экран, чтобы дашборд, показавший
    // «Подключение к агенту…», сразу загрузил список, не дожидаясь 3с-полла.
    // Повторные online — это реконнект уже загруженного дашборда: там свой
    // поллинг восстанавливает данные, перерисовка только мигнула бы скелетоном.
    if (status === 'online' && firstOnlineDone && transport) {
      const current = transport;
      void current.list().then(() => { if (transport === current) opts.rerender(); }).catch(() => undefined);
    }
    if (status === 'online' && !firstOnlineDone) {
      firstOnlineDone = true;
      opts.rerender();
    }
    // Каждый выход в online — повод освежить адреса прямого доступа: агент мог
    // переехать в другую сеть. Молча игнорируем отказ (старый агент кадра не знает,
    // гостю отдаётся пустой список) — это удобство, а не условие работы.
    if (status === 'online') void refreshLocalUrls();
    // Объявление возможностей (ADR 0018): обмен один на транспорт и запомнен
    // (capabilities.ts), так что два online подряд агента не переспрашивают. Гасит
    // его forgetCaps: потеря потока здесь и смена агента в dropTransport — после
    // любого из них следующий online объявляется заново (агент мог обновиться),
    // старый промолчит и пересечение останется пустым.
    if (status !== 'online') forgetCaps();
    else if (transport) void negotiateCaps(transport);
  };

  /** Спрашивает у агента его локальные адреса и запоминает их у известного агента. */
  const refreshLocalUrls = async (): Promise<void> => {
    const t = transport;
    const id = activeAgentId;
    if (!t || !id) return;
    try {
      const urls = await t.addresses();
      await saveAgentLocalUrls(id, urls);
      agents = await listAgents();
    } catch {
      // Нет ответа — оставляем то, что знали раньше.
    }
  };

  const LAST_AGENT_KEY = 'termhub.lastAgent';
  const readLastAgent = (): string | null => {
    try {
      return localStorage.getItem(LAST_AGENT_KEY);
    } catch {
      return null;
    }
  };

  // Подключение к агенту без перерисовки (для автовыбора на старте — до первого render).
  const connect = (agent: KnownAgent): void => {
    dropTransport();
    transport = new RelayTransport({
      url: wsUrl,
      identity,
      agent: { agentId: agent.agentId, edPub: agent.edPub },
      clientName,
      onLink,
      onScope: (scope, changed) => {
        if (!transport) return;
        reconcileOfflineScope({ origin: location.origin, storageKey: transport.storageKey, access: scope ?? 'owner' });
        if (scope) purgeRestoredLayout({ origin: location.origin, storageKey: transport.storageKey });
        if (changed) queueMicrotask(opts.rerender);
      },
    });
    activeAgentId = agent.agentId;
  };

  const selectAgent = (agent: KnownAgent): void => {
    if (activeAgentId === agent.agentId && transport) return;
    connect(agent);
    try {
      localStorage.setItem(LAST_AGENT_KEY, agent.agentId); // запоминаем последний
    } catch {
      // localStorage недоступен — просто не запоминаем.
    }
    opts.rerender();
  };

  // «Выбор сервера» из меню дашборда и по кружку статуса на экране терминала:
  // модалка со списком агентов и их прямыми адресами.
  const showPicker = (): void => {
    openServersModal({
      entries: agents.map((a) => ({
        id: a.agentId,
        name: a.name,
        state: a.agentId === activeAgentId ? 'current' : 'known',
        localUrls: a.localUrls ?? [],
      })),
      onSelect: (id) => {
        const agent = agents.find((a) => a.agentId === id);
        if (agent) selectAgent(agent);
      },
      onAdd: () => {
        location.hash = '#/pair';
        opts.rerender();
      },
    });
  };
  // Кружок статуса на экране терминала живёт в LAN-бандле и про агентов не знает —
  // отдаём ему открыватель через реестр (см. ui.setServerPicker).
  setServerPicker(showPicker);

  // Автовыбор последнего агента — при обновлении страницы не спрашиваем заново.
  const lastId = readLastAgent();
  const lastAgent = lastId ? agents.find((a) => a.agentId === lastId) : undefined;
  if (lastAgent) connect(lastAgent);

  /** Строка агента: выбор по клику + удаление. */
  const agentRow = (agent: KnownAgent): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'th-agent';

    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'th-agent__pick';
    const name = document.createElement('span');
    name.className = 'th-agent__name';
    name.textContent = agent.name;
    const id = document.createElement('span');
    id.className = 'th-agent__id';
    id.textContent = agent.agentId;
    pick.append(svgIcon('devices'), name, id);
    pick.addEventListener('click', () => selectAgent(agent));

    const del = iconButton('trash', t('remote.removeAgent'), () => {
      const source = { origin: location.origin, storageKey: `relay:${agent.agentId}:${b64(identity.edPub)}` };
      purgeRestoredLayout(source);
      purgeDraftSource(source);
      void offlineStore.purgeSource(source).catch(() => undefined);
      void removeAgent(agent.agentId)
        .then(() => listAgents())
        .then((next) => {
          agents = next;
          if (activeAgentId === agent.agentId) dropTransport();
          opts.rerender();
        });
    });

    row.append(pick, del);
    return row;
  };

  /** Экран выбора агента: список известных + «добавить по коду». */
  const mountAgentPicker = (root: HTMLElement): (() => void) => {
    root.replaceChildren();
    const header = renderHeader(false);
    root.append(header.el);

    const main = document.createElement('main');
    main.className = 'th-login';

    const card = document.createElement('div');
    card.className = 'th-login__card';

    const title = document.createElement('h1');
    title.className = 'th-login__title';
    title.textContent = t('remote.pickTitle');

    const subtitle = document.createElement('p');
    subtitle.className = 'th-login__subtitle';
    subtitle.textContent = agents.length ? t('remote.pickSubtitle') : t('remote.pickEmpty');
    card.append(title, subtitle);

    if (agents.length) {
      const list = document.createElement('div');
      list.className = 'th-agents';
      for (const agent of agents) list.append(agentRow(agent));
      card.append(list);
    }

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'th-btn th-btn--primary th-login__submit';
    add.textContent = t('remote.addByCode');
    add.addEventListener('click', () => {
      location.hash = '#/pair';
    });
    card.append(add);

    main.append(card);
    root.append(main);

    return () => {
      header.teardown();
      root.replaceChildren();
    };
  };

  const mountPair = (root: HTMLElement): (() => void) =>
    mountPairing(root, {
      wsUrl,
      identity,
      clientName,
      onPaired: (agent) => {
        void addAgent(agent)
          .then(() => listAgents())
          .then((next) => {
            agents = next;
            location.hash = '#/';
            selectAgent(agent);
          });
      },
      onCancel: () => {
        location.hash = '#/';
      },
    });

  return {
    render(root: HTMLElement, route: RemoteRoute): () => void {
      if (route.name === 'pair') return mountPair(root);
      if (route.name === 'term') {
        if (transport) return openTerminal(root, route.session, transport);
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      if (route.name === 'files') {
        if (transport) return mountFiles(root, transport);
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      if (route.name === 'sfiles') {
        if (transport) return mountFiles(root, transport, route.session);
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      if (route.name === 'srepo') {
        if (transport) return mountRepo(root, transport, route.session);
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      if (route.name === 'sgradle') {
        if (transport) return mountGradle(root, transport, route.session);
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      if (route.name === 'sfeed') {
        if (transport) return mountFeed(root, route.session, transport).teardown;
        location.hash = '#/';
        return mountAgentPicker(root);
      }
      // login/dashboard → дашборд активного агента или экран выбора.
      if (transport) return mountDashboard(root, transport, { onPickAgent: showPicker });
      return mountAgentPicker(root);
    },
    activeTransport: () => transport,
  };
}

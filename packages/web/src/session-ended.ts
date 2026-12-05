import { t } from './i18n';
import { termHash } from './routes';
import type { Transport } from './transport';
import { openModal } from './ui';

interface EndNotice {
  ended: boolean;
  owners: Set<() => void>;
  cleanup?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

// Лента, живой чат и терминал одной сессии могут сообщить о выходе одновременно.
// Запись живёт ровно столько, сколько её экраны, и не переживает новую сессию с тем же именем.
const notices = new WeakMap<Transport, Map<string, EndNotice>>();

export function sessionEndNotice(transport: Transport, session: string, onEnded: () => void = () => {}) {
  let sessions = notices.get(transport);
  if (!sessions) { sessions = new Map(); notices.set(transport, sessions); }
  let record = sessions.get(session);
  if (!record) { record = { ended: false, owners: new Set() }; sessions.set(session, record); }
  const notice = record;
  let disposed = false;
  const notify = (): void => { if (!disposed) onEnded(); };
  notice.owners.add(notify);
  // Поздно смонтированный вид должен успеть закончить создание своего DOM.
  if (notice.ended) queueMicrotask(notify);

  return {
    get ended(): boolean { return notice.ended; },
    show(): void {
      if (disposed || notice.ended) return;
      notice.ended = true;
      for (const owner of notice.owners) owner();
      notice.cleanup = openModal((close) => {
        const card = document.createElement('div');
        card.setAttribute('role', 'alertdialog');
        card.setAttribute('aria-modal', 'true');
        const head = document.createElement('div');
        head.className = 'th-modal__head';
        const title = document.createElement('h2');
        title.textContent = t('term.sessionEndedNamed', { name: session });
        card.setAttribute('aria-label', title.textContent);
        const actions = document.createElement('div');
        actions.className = 'th-modal__foot';
        const ok = document.createElement('button');
        ok.className = 'th-btn th-btn--primary';
        ok.textContent = t('term.sessionEndedOk');
        ok.addEventListener('click', () => {
          if (ok.disabled) return;
          ok.disabled = true;
          void (async () => {
            // Не держим человека на закрытой сессии при обрыве связи во время ОК.
            const fallback = new Promise<null>((resolve) => {
              notice.timer = setTimeout(() => resolve(null), 3000);
            });
            const rows = await Promise.race([transport.list().catch(() => null), fallback]);
            clearTimeout(notice.timer);
            if (notice.owners.size === 0) return;
            const next = rows?.find((row) => row.name !== session);
            close(next ? termHash(next.name) : '#/');
          })();
        });
        actions.append(ok);
        head.append(title);
        card.append(head, actions);
        return card;
      }, { dismissible: false });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      notice.owners.delete(notify);
      if (notice.owners.size !== 0) return;
      clearTimeout(notice.timer);
      notice.cleanup?.();
      sessions.delete(session);
    },
  };
}

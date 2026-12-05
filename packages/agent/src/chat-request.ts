// Запросы чата — один разбор на оба транспорта (образец — feed-request.ts): LAN приносит
// query-строку или тело POST, relay — payload кадра, а превращаются они в вызов здесь.
// Тело ответа у LAN и relay поэтому одно — и на отказе, и на сорванном вызове.

import type { ActResult, ChatAction, CommandsResult, LiveResult } from '@termhub/protocol/chat';
import { isResumeQuery, isNativeInput, NATIVE_COMMANDS, type NativeCommand } from '@termhub/protocol/chat';

/** Экран агента в сессии. */
export type LiveReader = (session: string) => Promise<LiveResult>;
/** Действие чата в сессии. */
export type ActRunner = (session: string, action: ChatAction) => Promise<ActResult>;

/** Команды агента сессии для подсказок. `verify` — сверить список с экраном агента: это
 *  нажимает клавиши в панели, без него вызов только читает. */
export type CommandsReader = (session: string, verify?: boolean) => Promise<CommandsResult>;

/** Имя сессии из запроса. Не строка — пустое имя: отказ выдаст сам вызов. Гостю это имя
 *  сверяют с расшаренной сессией — до всякого чтения экрана. */
export function chatSession(raw: Record<string, unknown>): string {
  return typeof raw.session === 'string' ? raw.session : '';
}

/** Состояние экрана по запросу любого транспорта. Не бросает. */
export async function livePage(read: LiveReader, raw: Record<string, unknown>): Promise<LiveResult> {
  try {
    return await read(chatSession(raw));
  } catch (err) {
    return { ok: false, reason: 'lookup-failed', detail: (err as Error).message };
  }
}

/** Список команд по запросу любого транспорта. Не бросает: сорванный вызов отвечает той же
 *  причиной, что и прочие запросы чата. Сверку включает только поле `verify`, равное
 *  `true`: строка из адреса запроса (`verify=1`) её не включает — GET обязан только читать. */
export async function commandsPage(read: CommandsReader, raw: Record<string, unknown>): Promise<CommandsResult> {
  try {
    return await read(chatSession(raw), raw.verify === true);
  } catch (err) {
    return { ok: false, reason: 'lookup-failed', detail: (err as Error).message };
  }
}

/** Действие по запросу любого транспорта. Не бросает; тело, в котором действия не
 *  разобрать, до панели не доходит вовсе. */
export async function actPage(act: ActRunner, raw: Record<string, unknown>): Promise<ActResult> {
  const action = parseAction(raw.action);
  if (!action) return { ok: false, reason: 'unsupported', detail: 'not a chat action' };
  try {
    return await act(chatSession(raw), action);
  } catch (err) {
    return { ok: false, reason: 'lookup-failed', detail: (err as Error).message };
  }
}

/** Действие из чужого JSON: только известные виды и только поля своего вида, каждое —
 *  своего типа. Лишние поля отбрасываются, битое действие — `null`. */
export function parseAction(value: unknown): ChatAction | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case 'command':
      if (!NATIVE_COMMANDS.includes(raw.command as NativeCommand) || typeof raw.key !== 'string' || !raw.key || raw.key.length > 128) return null;
      return { kind: 'command', command: raw.command as NativeCommand, key: raw.key };
    case 'native': {
      if (typeof raw.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(raw.stamp)) return null;
      const base = { kind: 'native', stamp: raw.stamp } as const;
      if (raw.op === 'move' && (raw.direction === 'up' || raw.direction === 'down')) return { ...base, op: raw.op, direction: raw.direction };
      if (raw.op === 'select' && typeof raw.option === 'string' && /^[\w.-]{1,64}$/.test(raw.option)) return { ...base, op: raw.op, option: raw.option };
      if (raw.op === 'control' && typeof raw.control === 'string' && /^[a-z][a-z-]{0,39}$/.test(raw.control)) return { ...base, op: raw.op, control: raw.control };
      if (raw.op === 'input' && isNativeInput(raw.text)) return { ...base, op: raw.op, text: raw.text };
      return null;
    }
    case 'prompt':
      if (typeof raw.text !== 'string') return null;
      return {
        kind: 'prompt',
        text: raw.text,
        ...(raw.over === true ? { over: true } : {}),
        // Ключ идемпотентности: только у запроса; негодное значение — запрос без ключа.
        ...(typeof raw.key === 'string' && raw.key !== '' && raw.key.length <= 128 ? { key: raw.key } : {}),
      };
    case 'answer': {
      if (typeof raw.stamp !== 'string') return null;
      if (raw.option !== undefined && typeof raw.option !== 'string') return null;
      if (raw.text !== undefined && typeof raw.text !== 'string') return null;
      if (raw.options !== undefined && !(Array.isArray(raw.options) && raw.options.every((k) => typeof k === 'string'))) {
        return null;
      }
      return {
        kind: 'answer',
        stamp: raw.stamp,
        ...(raw.option === undefined ? {} : { option: raw.option }),
        ...(raw.options === undefined ? {} : { options: raw.options as string[] }),
        ...(raw.text === undefined ? {} : { text: raw.text }),
      };
    }
    case 'mark':
      if (typeof raw.stamp !== 'string' || typeof raw.option !== 'string' || typeof raw.on !== 'boolean') return null;
      if (raw.text !== undefined && typeof raw.text !== 'string') return null;
      return {
        kind: 'mark',
        stamp: raw.stamp,
        option: raw.option,
        on: raw.on,
        ...(raw.text === undefined ? {} : { text: raw.text }),
      };
    case 'step':
      if (typeof raw.stamp !== 'string' || typeof raw.to !== 'number' || !Number.isInteger(raw.to)) return null;
      return { kind: 'step', stamp: raw.stamp, to: raw.to };
    case 'resume': {
      if (typeof raw.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(raw.stamp)) return null;
      const base = { kind: 'resume', stamp: raw.stamp } as const;
      if (raw.op === 'cancel') return { ...base, op: raw.op };
      if (raw.op === 'move' && (raw.direction === 'up' || raw.direction === 'down')) {
        return { ...base, op: raw.op, direction: raw.direction };
      }
      if (raw.op === 'search' && isResumeQuery(raw.query)) return { ...base, op: raw.op, query: raw.query.trim() };
      if (raw.op === 'select' && typeof raw.option === 'string' && /^[1-9]\d{0,5}$/.test(raw.option)) {
        return { ...base, op: raw.op, option: raw.option };
      }
      return null;
    }
    case 'mode':
      return typeof raw.to === 'string' ? { kind: 'mode', to: raw.to } : null;
    case 'model':
      // Модель выбирают в меню самого агента: имя здесь ничего не решает.
      return { kind: 'model', to: typeof raw.to === 'string' ? raw.to : '' };
    case 'unqueue':
    case 'send-now':
      if (raw.stamp !== undefined && (typeof raw.stamp !== 'string' || !/^[0-9a-f]{64}$/.test(raw.stamp))) return null;
      if (raw.queued !== undefined && (typeof raw.queued !== 'number' || !Number.isSafeInteger(raw.queued) || raw.queued < 0)) return null;
      return {
        kind: raw.kind,
        ...(raw.stamp === undefined ? {} : { stamp: raw.stamp as string }),
        ...(raw.queued === undefined ? {} : { queued: raw.queued as number }),
      };
    case 'interrupt':
    case 'compact':
    case 'take-input':
    case 'show-question':
    case 'seen':
      return { kind: raw.kind };
    default:
      return null;
  }
}

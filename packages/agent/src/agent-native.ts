// Измеренные меню CLI: публичная карточка отдельно от разрешённых на этом экране клавиш.
import type { AgentId, NativeCommand, ScreenNative } from '@termhub/protocol/chat';

import { readCodexNative, readCodexReport } from './agent-native-codex.js';
import { readClaudeNative, readClaudeReport } from './agent-native-claude.js';

export interface NativeSnapshot {
  menu: Omit<ScreenNative, 'stamp'>;
  keys: Record<string, string>;
  navigation?: { up: string; down: string };
  input?: { clear: string; end?: string };
  focus?: 'tabs' | 'list';
  historyChanged?: boolean;
  scope?: string;
  /** Тело без чисто визуального таймера; остальные поля по-прежнему входят в stamp. */
  stampBody?: string;
  /** Измеренный результат остановки задачи — она исчезла из активного списка. */
  stopTask?: string;
  activeTasks?: string[];
}

export const NATIVE_SLASH: Record<AgentId, Partial<Record<NativeCommand, string>>> = {
  codex: { model: 'model', permissions: 'permissions', new: 'new', fork: 'fork', status: 'status', tasks: 'agents', mcp: 'mcp' },
  claude: { model: 'model', permissions: 'permissions', new: 'clear', fork: 'branch', status: 'status', usage: 'usage', context: 'context', tasks: 'tasks', rewind: 'rewind', mcp: 'mcp' },
  // opencode нет: его нативные меню не измерены, и слэш-команды идут обычным текстом —
  // TUI opencode сам открывает по ним меню. Своих панелей чат для него не рисует.
  opencode: {},
};

export function nativeCommand(agent: AgentId, text: string): NativeCommand | undefined {
  if (agent === 'codex' && text.trim() === '/clear') return 'new';
  if (agent === 'codex' && text.trim() === '/mcp verbose') return 'mcp';
  return (Object.entries(NATIVE_SLASH[agent]) as [NativeCommand, string][]).find(([, name]) => text.trim() === `/${name}`)?.[0];
}

export function nativeLines(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\s+$/u, ''));
}

export function readNative(raw: readonly string[], agent: AgentId): NativeSnapshot | undefined {
  const lines = nativeLines(raw);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  if (!lines.length || lines.length > 500 || lines.some((s) => s.length > 4096)) return;
  return agent === 'codex' ? readCodexNative(lines, raw) : readClaudeNative(lines, raw);
}

export function readNativeReport(raw: readonly string[], agent: AgentId, command: NativeCommand): NativeSnapshot | undefined {
  const lines = nativeLines(raw);
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  if (lines.length > 500 || lines.some((s) => s.length > 4096)) return;
  return agent === 'codex' ? readCodexReport(lines, command) : readClaudeReport(lines, command);
}

// Метаданные ленты без тел вложений; модуль не импортирует криптографию.
export interface RichAsset {
  kind: 'image' | 'audio' | 'video' | 'resource';
  name?: string;
  mime?: string;
  size?: number;
  /** Курсор строки с байтами и общий номер вложения внутри этой строки. */
  ref?: { cursor: string; index: number };
  url?: string;
  path?: string;
  unavailable?: 'too-large' | 'unsupported' | 'invalid';
}

export interface RichSource {
  id: string;
  title?: string;
  url?: string;
  snippet?: string;
}

export type RichTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';
export interface RichPlanItem { text: string; status: RichTaskStatus; activeForm?: string }
export type RichActivity =
  | { kind: 'plan'; items: RichPlanItem[]; explanation?: string }
  | { kind: 'task'; id: string; subject?: string; description?: string; activeForm?: string;
      status?: RichTaskStatus; owner?: string; blocks?: string[]; blockedBy?: string[] }
  | { kind: 'agent'; id: string; name?: string; parent?: string;
      status: 'started' | 'interacted' | 'running' | 'completed' | 'interrupted' | 'failed';
      model?: string; reasoningEffort?: string; task?: string }
  | { kind: 'agent-message'; author: string; recipient?: string; text: string };

export type AssetChunkResult =
  | { ok: true; mime: string; size: number; offset: number; data: string; eof: boolean }
  | { ok: false; reason: string; detail: string };

export const RICH_ASSET_LIMIT = 20 * 1024 * 1024;
export const RICH_ASSET_CHUNK = 64 * 1024;

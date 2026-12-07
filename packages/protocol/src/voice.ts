export type VoiceAgent = 'claude' | 'codex';
export type VoiceProvider = VoiceAgent | 'deepseek' | 'gigachat';
export function voiceProviderFor(agent: string | undefined, model: string | undefined): VoiceProvider | undefined {
  if (agent === 'codex') return 'codex';
  if (!model) return undefined;
  // Провайдеры транскрипции DeepSeek и GigaChat не привязаны к агенту: любой агент
  // с их моделью распознаётся одинаково.
  if (/^deepseek\b/i.test(model)) return 'deepseek';
  if (/^gigachat\b/i.test(model)) return 'gigachat';
  if (agent === 'claude' && /^(?:claude|sonnet|opus|haiku|fable)\b/i.test(model)) return 'claude';
  return undefined;
}
export type VoiceLanguage = 'ru' | 'en';
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_SECONDS = 120;
export const VOICE_MAX_BYTES = 44 + VOICE_SAMPLE_RATE * 2 * VOICE_MAX_SECONDS;
export const VOICE_CHUNK_BYTES = 12 * 1024;
export const VOICE_REQUEST_BYTES = 20 * 1024;
export const VOICE_TEXT_BYTES = 32 * 1024;
export type VoiceFailure = 'deepseek-key' | 'deepseek-endpoint' | 'balance' | 'unsupported' | 'invalid' | 'limit' | 'busy' | 'expired' | 'changed' | 'forbidden' | 'session-ended' | 'login' | 'login-expired' | 'restricted' | 'rate-limit' | 'unavailable' | 'cancelled' | 'empty' | 'gigachat-key';
type VoiceBase = { session: string; agent: VoiceProvider };
export type VoiceRequest = VoiceBase & (
  | { op: 'check' }
  | { op: 'start'; stamp: string; size: number; language: VoiceLanguage }
  | { op: 'append'; upload: string; offset: number; data: string }
  | { op: 'finish' | 'cancel'; upload: string }
);
export type VoiceResult =
  | { ok: true; agent: VoiceProvider; stamp?: string; upload?: string; offset?: number; text?: string }
  | { ok: false; reason: VoiceFailure };

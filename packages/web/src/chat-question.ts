import type { ChatAction, LiveState, ScreenQuestion } from '@termhub/protocol/chat';
import type { FeedQuestion } from './api';

export type QuestionMode = 'native' | 'pending' | 'message' | 'unavailable';
export type QuestionPick = { label: string } | { text: string };

const normal = (text: string): string => text.replace(/\s+/gu, ' ').trim();

export function sameQuestion(asked: FeedQuestion, screen: ScreenQuestion): boolean {
  const title = normal(asked.text);
  const sameTitle = normal(screen.title) === title || normal([screen.title, screen.body].filter(Boolean).join(' ')) === title;
  if (!sameTitle || screen.multi) return false;
  const labels = (asked.options ?? []).map(o => normal(o.label));
  const shown = screen.options.filter(o => !o.free);
  return labels.length === shown.length &&
    labels.every((label, index) => label === normal(shown[index]!.label)) &&
    (labels.length > 0 || screen.field !== undefined);
}

export function codexQuestionMode(asked: FeedQuestion, live: LiveState | null): QuestionMode {
  if (live?.agent !== 'codex') return 'unavailable';
  const screen = live.screen;
  if (screen.kind === 'question' && screen.question && sameQuestion(asked, screen.question)) return 'native';
  if (screen.kind !== 'idle' && screen.kind !== 'working') return 'unavailable';
  if (screen.pending) return 'pending';
  return 'message';
}

export function nativeAnswer(screen: ScreenQuestion, pick: QuestionPick): Extract<ChatAction, { kind: 'answer' }> | undefined {
  if ('text' in pick) return screen.field === undefined && !screen.freeText ? undefined : { kind: 'answer', stamp: screen.stamp, text: pick.text };
  const option = screen.options.find(o => !o.free && normal(o.label) === normal(pick.label));
  return option && { kind: 'answer', stamp: screen.stamp, option: option.key };
}

export function questionQuote(question: string): string {
  return question.split(/\r?\n/).map(line => '> ' + line).join('\n') + '\n\n';
}

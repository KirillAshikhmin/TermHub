import type { ChatAction, LiveState, ScreenQuestion } from '@termhub/protocol/chat';
import type { FeedQuestion } from './api';
import { renderMarkdown } from './markdown';

export type QuestionMode = 'native' | 'pending' | 'message' | 'unavailable';
export type QuestionPick = { label: string } | { text: string };

const normal = (text: string): string => text.replace(/\s+/gu, ' ').trim();

// В журнале Codex остаётся Markdown, в очереди — оформленный текст. Адрес ссылки
// тоже часть вопроса: одинаковые подписи могут вести к разным файлам.
const visibleTitles = new WeakMap<FeedQuestion, string>();
function visibleTitle(asked: FeedQuestion): string {
  const cached = visibleTitles.get(asked);
  if (cached !== undefined) return cached;
  const fragment = renderMarkdown(asked.text, { localLinks: true, highlight: false });
  for (const link of fragment.querySelectorAll<HTMLElement>('.th-md__pathlink, .th-md__link')) {
    const target = link.dataset.path ?? link.getAttribute('href');
    if (target && target !== link.textContent) link.append(' (' + target + ')');
  }
  for (const br of fragment.querySelectorAll('br')) br.replaceWith(' ');
  const title = normal([...fragment.childNodes].map(n => n.textContent).join(' '));
  visibleTitles.set(asked, title);
  return title;
}

export function sameQuestion(asked: FeedQuestion, screen: ScreenQuestion): boolean {
  if (screen.multi || asked.multi) return false;
  const labels = (asked.options ?? []).map(o => normal(o.label));
  const shown = screen.options.filter(o => !o.free);
  // В синхронном вопросе Codex добавляет собственный пункт для заметки.
  if (screen.freeText && shown.length === labels.length + 1 && shown.at(-1)?.label === 'None of the above') shown.pop();
  if (labels.length !== shown.length || (!labels.length && screen.field === undefined) ||
      !labels.every((label, index) => label === normal(shown[index]!.label))) return false;
  const title = normal(screen.title);
  const full = normal([screen.title, screen.body].join(' '));
  const matches = (text: string) => !!text && (title === text || full === text);
  return matches(normal(asked.text)) || matches(visibleTitle(asked));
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

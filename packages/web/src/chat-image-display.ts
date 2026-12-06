import { t } from './i18n';
import { iconButton } from './ui';

const KEY = 'termhub.chat.imagesCollapsed';
let fallback: boolean | undefined;
interface ImageControl { setExpanded(expanded: boolean): void; expanded(): boolean }
const controls = new WeakMap<HTMLButtonElement, ImageControl>();
const preferences = new WeakMap<HTMLElement, boolean | null>();

export function chatImagesExpanded(chat: HTMLElement, normallyExpanded = true): boolean {
  if (!preferences.has(chat)) {
    try {
      const stored = localStorage.getItem(KEY);
      preferences.set(chat, stored === null ? null : stored !== '1');
    } catch { preferences.set(chat, fallback ?? null); }
  }
  return preferences.get(chat) ?? normallyExpanded;
}

export function registerImageToggle(button: HTMLButtonElement, setExpanded: (expanded: boolean) => void,
  expanded = () => button.getAttribute('aria-expanded') === 'true'): void {
  button.dataset.chatImageToggle = '';
  controls.set(button, { setExpanded, expanded });
}

export function mountChatImageToggle(feed: HTMLElement, chat: HTMLElement) {
  const selector = '[data-chat-image-toggle]';
  const buttons = () => [...feed.querySelectorAll<HTMLButtonElement>(selector)];
  const expanded = (current: HTMLButtonElement[]) => current.length
    ? current.some(btn => controls.get(btn)?.expanded()) : chatImagesExpanded(chat);
  const button = iconButton('image', t('chat.image.collapseAll'), () => {
    const current = buttons();
    const expand = !expanded(current);
    preferences.set(chat, expand);
    fallback = expand;
    try { localStorage.setItem(KEY, expand ? '0' : '1'); } catch { /* Выбор действует до перезагрузки. */ }
    for (const control of current) controls.get(control)?.setExpanded(expand);
    paint();
  });
  button.dataset.toggle = 'images';
  button.classList.add('th-feed__tool');
  const paint = () => {
    const open = expanded(buttons());
    button.title = t(open ? 'chat.image.collapseAll' : 'chat.image.expandAll');
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(open));
    button.classList.toggle('is-on', open);
  };
  const containsControl = (node: Node) => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
  const observer = new MutationObserver(changes => {
    if (changes.some(change => change.type === 'attributes'
      ? (change.target as Element).matches(selector)
      : [...change.addedNodes, ...change.removedNodes].some(containsControl))) paint();
  });
  observer.observe(feed, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded', 'data-chat-image-toggle'] });
  paint();
  return { button, teardown: () => observer.disconnect() };
}

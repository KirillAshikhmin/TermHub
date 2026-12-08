// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/theme.css'), 'utf8');

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
});

it('заголовки групп не сжимаются при переполнении столбца сессий', () => {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  const tabs = document.createElement('div');
  tabs.className = 'th-tabs';
  tabs.style.cssText = 'display:flex;flex-direction:column;height:200px;overflow-y:auto';
  for (let i = 0; i < 40; i++) {
    const group = document.createElement('div');
    group.className = 'th-group';
    group.textContent = `Project ${i}`;
    group.style.display = 'block';
    const tab = document.createElement('div');
    tab.className = 'th-tab';
    tab.textContent = `Session ${i}`;
    tabs.append(group, tab);
  }
  document.body.append(tabs);
  for (const group of tabs.querySelectorAll('.th-group')) {
    expect(getComputedStyle(group).flexShrink).toBe('0');
  }
  expect(getComputedStyle(tabs).overflowY).toBe('auto');
});

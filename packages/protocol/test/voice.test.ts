// Выбор провайдера распознавания голоса по агенту и модели. Транскрипция DeepSeek от
// агента не зависит: у opencode с моделью DeepSeek она работает, как у Claude.

import { describe, expect, it } from 'vitest';
import { voiceProviderFor } from '../src/voice.js';

describe('voiceProviderFor', () => {
  it('codex — свой провайдер, независимо от модели', () => {
    expect(voiceProviderFor('codex', 'gpt-6-astra')).toBe('codex');
    expect(voiceProviderFor('codex', undefined)).toBe('codex');
  });

  it('модель DeepSeek — провайдер deepseek у любого агента', () => {
    expect(voiceProviderFor('claude', 'deepseek-v4-pro')).toBe('deepseek');
    expect(voiceProviderFor('opencode', 'DeepSeek V4 Pro DeepSeek')).toBe('deepseek');
  });

  it('opencode: DeepSeek → deepseek, GigaChat → gigachat, прочее — нет распознавания', () => {
    expect(voiceProviderFor('opencode', 'DeepSeek V4 Pro DeepSeek')).toBe('deepseek');
    expect(voiceProviderFor('opencode', 'GigaChat 4 708B GigaChat AI Studio')).toBe('gigachat');
    expect(voiceProviderFor('opencode', 'Qwen 3 8B')).toBeUndefined();
  });

  it('claude с моделью Claude — свой провайдер; без модели — нет', () => {
    expect(voiceProviderFor('claude', 'Sonnet 5.5')).toBe('claude');
    expect(voiceProviderFor('claude', undefined)).toBeUndefined();
    expect(voiceProviderFor(undefined, 'gpt-6-astra')).toBeUndefined();
  });
});

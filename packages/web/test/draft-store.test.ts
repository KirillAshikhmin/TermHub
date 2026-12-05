// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDraftStore, purgeDraftSource, readLegacyDraft, removeLegacyDraft } from '../src/draft-store';
import type { OfflineScope } from '../src/offline-store';

const owner: OfflineScope = { origin: 'https://relay.test', storageKey: 'relay:agent-a:client-a', access: 'owner' };
const attempt = { key: 'stable-attempt', text: 'sent with context', at: 100, knownHumanIds: ['old'], state: 'sending' as const, over: false };
beforeEach(() => localStorage.clear());

describe('черновик и неоднозначная отправка', () => {
  it('сохраняет текст и ссылки файлов отдельно для одноимённых сессий на разных источниках', () => {
    const draft = createDraftStore(owner, 'work');
    expect(draft.write({ text: 'local text', files: [{ name: 'image.png', path: '/tmp/image.png', image: true }] })).toBe(true);
    expect(createDraftStore(owner, 'work').read()).toMatchObject({ text: 'local text', files: [{ name: 'image.png', path: '/tmp/image.png', image: true }], pending: null });
    expect(createDraftStore({ ...owner, storageKey: 'relay:agent-b:client-a' }, 'work').read().text).toBe('');
    expect(createDraftStore({ ...owner, origin: 'https://other.test' }, 'work').read().text).toBe('');
    expect(createDraftStore(owner, 'other').read().text).toBe('');
  });

  it('попытка переживает перезагрузку и редактирование, а её ключ не меняется без действия пользователя', () => {
    const draft = createDraftStore(owner, 'work');
    draft.write({ text: 'original', files: [] });
    expect(draft.beginAttempt(attempt)).toBe(true);
    const reloaded = createDraftStore(owner, 'work');
    expect(reloaded.read().pending).toEqual(attempt);
    reloaded.write({ text: 'next draft', files: [] });
    expect(reloaded.read()).toMatchObject({ text: 'next draft', pending: attempt });
    expect(reloaded.clearAttempt('unrelated')).toBe(false);
    expect(reloaded.read().pending?.key).toBe('stable-attempt');
    expect(reloaded.clearAttempt('stable-attempt')).toBe(true);
    expect(reloaded.read()).toMatchObject({ text: 'next draft', pending: null });
  });

  it('не перезаписывает неподтверждённую попытку новым ключом', () => {
    const draft = createDraftStore(owner, 'work');
    draft.beginAttempt(attempt);
    expect(draft.beginAttempt({ ...attempt, key: 'new' })).toBe(false);
    expect(draft.read().pending?.key).toBe('stable-attempt');
  });

  it('снимает возможность повтора старой попытки и возвращает её в черновик только явно', () => {
    const draft = createDraftStore(owner, 'work');
    draft.write({ text: 'keep current draft', files: [] });
    expect(draft.beginAttempt(attempt)).toBe(true);
    const fromOtherTab = createDraftStore(owner, 'work');
    expect(fromOtherTab.detachAttempt('unrelated')).toBe(true);
    expect(draft.read().pending).toEqual(attempt);
    expect(fromOtherTab.detachAttempt(attempt.key)).toBe(true);
    const reloaded = createDraftStore(owner, 'work');
    expect(reloaded.read().pending).toBeNull();
    expect(reloaded.read().recoveries).toEqual([{ key: attempt.key, text: attempt.text }]);
    expect(reloaded.beginAttempt(attempt)).toBe(false);
    expect(draft.clearAttempt(attempt.key)).toBe(false);
    expect(reloaded.beginAttempt({ ...attempt, key: 'next' })).toBe(true);
    expect(fromOtherTab.detachAttempt(attempt.key)).toBe(true);
    expect(reloaded.restoreAttempt(attempt.key, { text: 'keep current draft', files: [] })).toEqual({
      text: 'sent with context\nkeep current draft', files: [],
    });
    expect(createDraftStore(owner, 'work').read()).toMatchObject({ text: 'sent with context\nkeep current draft', pending: { key: 'next' } });
    expect(createDraftStore(owner, 'work').read().recoveries).toBeUndefined();
  });

  it('смена scope и отзыв удаляют текст/попытку и инвалидируют прежний handle', () => {
    const draft = createDraftStore(owner, 'work');
    draft.write({ text: 'owner secret', files: [] });
    draft.beginAttempt(attempt);
    const guest = createDraftStore({ ...owner, access: { session: 'work', write: false, files: false } }, 'work');
    expect(guest.read().text).toBe('');
    expect(draft.write({ text: 'late save', files: [] })).toBe(false);
    expect(draft.beginAttempt(attempt)).toBe(false);
    guest.write({ text: 'guest text', files: [] });
    expect(purgeDraftSource(owner)).toBe(true);
    expect(guest.write({ text: 'late', files: [] })).toBe(false);
    expect(guest.read().pending).toBeNull();
    expect(createDraftStore(owner, 'work').read().text).toBe('');
  });

  it('старый unscoped черновик доступен только явным восстановлением', () => {
    localStorage.setItem('termhub.chatDraft.work', JSON.stringify({ text: 'old ambiguous', files: [] }));
    expect(createDraftStore(owner, 'work').read().text).toBe('');
    expect(readLegacyDraft('work')?.text).toBe('old ambiguous');
    expect(localStorage.getItem('termhub.chatDraft.work')).not.toBeNull();
    expect(removeLegacyDraft('work')).toBe(true);
    expect(readLegacyDraft('work')).toBeNull();
  });

  it('при отказе localStorage попытка не считается сохранённой', () => {
    const draft = createDraftStore(owner, 'work');
    draft.write({ text: 'keep', files: [] });
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(draft.beginAttempt(attempt)).toBe(false);
    expect(draft.write({ text: 'replace', files: [] })).toBe(false);
    spy.mockRestore();
    expect(draft.read()).toMatchObject({ text: 'keep', pending: null });
  });

  it('не сохраняет bytes/миниатюры вложений и отвергает размер вместо скрытой обрезки', () => {
    const draft = createDraftStore(owner, 'work');
    draft.write({ text: 'keep', files: [{ name: 'a', path: '/a', image: false, bytes: 'secret' } as { name: string; path: string; image: boolean }] });
    expect(JSON.stringify(draft.read())).not.toContain('secret');
    expect(draft.write({ text: 'x'.repeat(1024 * 1024), files: [] })).toBe(false);
    expect(draft.read().text).toBe('keep');
  });
});

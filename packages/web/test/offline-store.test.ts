// @vitest-environment happy-dom
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OfflineStore, offlineScopeKey, type OfflineScope } from '../src/offline-store';
import type { FeedEntry } from '../src/api';

const owner: OfflineScope = { origin: 'https://relay.test', storageKey: 'relay:agent-a:client-a', access: 'owner' };
const guest: OfflineScope = { ...owner, access: { session: 'work', write: false, files: false } };
const input = (text = 'confirmed') => ({
  session: 'work', title: 'Work', sourceLabel: 'My Mac',
  entries: [{ id: 'one', at: 10, kind: 'agent' as const, text }],
  window: { bof: false, eof: true, complete: true, skipped: 0 },
});

let store: OfflineStore;
let factory: IDBFactory;
beforeEach(() => {
  factory = new IDBFactory();
  store = new OfflineStore({ indexedDB: factory });
});

describe('выбранная офлайн-копия', () => {
  it('переживает новый экземпляр хранилища и отличает загруженное окно от полного текста', async () => {
    const lease = await store.registerScope(owner);
    const first = await store.save(lease, input());
    const reopened = new OfflineStore({ indexedDB: factory });
    expect((await reopened.read(first.id))?.entries[0]?.text).toBe('confirmed');
    expect((await reopened.list())[0]).toMatchObject({ sourceLabel: 'My Mac', coverage: 'window', session: 'work' });
    const complete = await store.save(lease, { ...input(), window: { bof: true, eof: true, complete: true, skipped: 0 } });
    expect(complete.coverage).toBe('full');
    expect(await reopened.list()).toHaveLength(1);
  });

  it('хранит только подтверждённый текст и разрешённые поля, без rich/private данных', async () => {
    const lease = await store.registerScope(owner);
    const rich = { id: 'a', at: 11, kind: 'agent' as const, text: 'safe', assets: [{ bytes: 'secret' }], privateContent: { secret: 1 }, followup: 'run', cursor: '1:2', detail: true };
    const local = { id: 'local', at: 12, kind: 'human' as const, text: 'not delivered', local: true };
    const snapshot = await store.save(lease, { ...input(), entries: [rich as unknown as FeedEntry, local] });
    expect(snapshot.entries).toEqual([{ id: 'a', at: 11, kind: 'agent', text: 'safe' }]);
    expect(JSON.stringify(await store.read(snapshot.id))).not.toContain('secret');
  });

  it('обрезанная запись и пропущенные строки не называются полным архивом', async () => {
    const lease = await store.registerScope(owner);
    const full = { bof: true, eof: true, complete: true, skipped: 0 };
    const truncated = await store.save(lease, { ...input(), window: full, entries: [{ ...input().entries[0]!, truncated: true }] });
    expect(truncated.coverage).toBe('window');
    const skipped = await store.save(lease, { ...input(), window: { ...full, skipped: 3 } });
    expect(skipped.coverage).toBe('window');
  });

  it('разделяет одноимённые сессии по origin, агенту и клиенту', async () => {
    for (const scope of [owner, { ...owner, origin: 'https://other.test' }, { ...owner, storageKey: 'relay:agent-b:client-a' }, { ...owner, storageKey: 'relay:agent-a:client-b' }]) {
      const lease = await store.registerScope(scope);
      await store.save(lease, input(offlineScopeKey(scope)));
    }
    expect(await store.list()).toHaveLength(4);
    expect(await store.list(owner)).toHaveLength(1);
    const foreign = (await store.list({ ...owner, storageKey: 'relay:agent-b:client-a' }))[0]!;
    expect(await store.read(foreign.id, owner)).toBeNull();
  });

  it('смена подтверждённых прав удаляет старые копии и запрещает гостю другую сессию', async () => {
    const lease = await store.registerScope(owner);
    await store.save(lease, input('owner secret'));
    const guestLease = await store.registerScope(guest);
    expect(await store.list()).toEqual([]);
    await expect(store.save(lease, input('late owner response'))).rejects.toMatchObject({ code: 'stale-scope' });
    await expect(store.save(guestLease, { ...input(), session: 'other' })).rejects.toMatchObject({ code: 'forbidden' });
    await store.save(guestLease, input('shared'));
    expect((await store.list(guest))[0]?.entries[0]?.text).toBe('shared');
  });

  it('отзыв/удаление источника оставляет tombstone даже для старого экземпляра', async () => {
    const lease = await store.registerScope(owner);
    await store.save(lease, input());
    await new OfflineStore({ indexedDB: factory }).purgeSource(owner);
    await expect(store.save(lease, input('late'))).rejects.toMatchObject({ code: 'stale-scope' });
    expect(await store.list()).toEqual([]);
    const next = await store.registerScope(owner);
    expect(next.generation).not.toBe(lease.generation);
  });

  it('отзыв опережает сохранение другой вкладки, пока та открывает IndexedDB', async () => {
    const lease = await store.registerScope(owner);
    const late = new OfflineStore({ indexedDB: factory });
    const saving = late.save(lease, input('late response'));
    const rejected = expect(saving).rejects.toMatchObject({ code: 'stale-scope' });
    await store.purgeSource(owner);
    await rejected;
    expect(await store.list()).toEqual([]);
  });

  it('удаление копии и очистка не позволяют старой попытке сохранения вернуть её', async () => {
    let lease = await store.registerScope(owner);
    const snapshot = await store.save(lease, input());
    await store.remove(snapshot.id);
    await expect(store.save(lease, input('late'))).rejects.toMatchObject({ code: 'stale-scope' });
    lease = await store.registerScope(owner);
    await store.save(lease, input());
    await store.clear();
    await expect(store.save(lease, input('late'))).rejects.toMatchObject({ code: 'stale-scope' });
    expect(await store.list()).toEqual([]);
  });

  it('превышение предела не обрезает новую копию и не уничтожает предыдущую', async () => {
    store = new OfflineStore({ indexedDB: factory, limits: { maxSnapshotBytes: 1800, maxSnapshots: 1 } });
    const lease = await store.registerScope(owner);
    const first = await store.save(lease, input('original'));
    await expect(store.save(lease, input('x'.repeat(2000)))).rejects.toMatchObject({ code: 'limit' });
    await expect(store.save(lease, { ...input(), session: 'second' })).rejects.toMatchObject({ code: 'limit' });
    expect((await store.read(first.id))?.entries[0]?.text).toBe('original');
  });

  it('ошибка квоты сохраняет прежнюю транзакцию и явно возвращается вызывающему', async () => {
    const lease = await store.registerScope(owner);
    const first = await store.save(lease, input('original'));
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });
    await expect(store.save(lease, input('replacement'))).rejects.toMatchObject({ code: 'quota' });
    spy.mockRestore();
    expect((await store.read(first.id))?.entries[0]?.text).toBe('original');
  });

  it('недоступное хранилище и неизвестные права не превращаются в успешное сохранение', async () => {
    const denied = new OfflineStore({ indexedDB: { open() { throw new DOMException('denied', 'SecurityError'); } } as unknown as IDBFactory });
    await expect(denied.registerScope(owner)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(store.registerScope({ ...owner, access: null } as unknown as OfflineScope)).rejects.toMatchObject({ code: 'invalid' });
  });
});

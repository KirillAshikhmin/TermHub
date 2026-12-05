import { createDraftStore } from './draft-store';
import type { Transport } from './transport';
import { offlineStore, type OfflineScope } from './offline-store';

/** List подтверждает права: до первого ответа relay scope ещё неизвестен. */
export async function confirmedOfflineScope(transport: Transport, session?: string): Promise<OfflineScope> {
  const sessions = await transport.list();
  if (session && !sessions.some((item) => item.name === session)) throw new Error('session unavailable');
  if (transport.mode === 'relay' && !transport.storageKey) throw new Error('source unavailable');
  const access = transport.clientScope ? { ...transport.clientScope } : 'owner';
  if (access !== 'owner' && session && access.session !== session) throw new Error('session not shared');
  return { origin: location.origin, storageKey: transport.storageKey ?? `lan:${location.origin}`, access };
}

/** Права могли сузиться между подключениями того же устройства. */
export function reconcileOfflineScope(scope: OfflineScope): void {
  createDraftStore(scope, scope.access === 'owner' ? '__scope__' : scope.access.session);
  void offlineStore.registerScope(scope).catch(() => undefined);
}

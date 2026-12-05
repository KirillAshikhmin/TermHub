import type { ActResult, NativeAction, ScreenState } from '@termhub/protocol/chat';
import { isNativeInput } from '@termhub/protocol/chat';
import type { NativeSnapshot } from './agent-native.js';

export interface NativeObserved { screen: ScreenState; native?: NativeSnapshot }
export interface NativeDriver {
  read(): Promise<NativeObserved>;
  send(keys: string): Promise<void>;
  paste(text: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}
const stale = (): ActResult => ({ ok: false, reason: 'stale', detail: 'the command menu changed; no further keys were sent' });
const stamp = (view: NativeObserved) => view.screen.native?.stamp;
const rows = (view: NativeObserved) => view.native?.menu.entries ?? [];
const selected = (view: NativeObserved) => rows(view).findIndex((entry) => entry.selected);
const identity = (view: NativeObserved) => JSON.stringify(rows(view).map(({ selected: _selected, ...row }) => row));
const context = (view: NativeObserved) => JSON.stringify([view.native?.menu.id, view.native?.menu.title, view.native?.scope]);

export async function actNative(initial: NativeObserved, action: NativeAction, io: NativeDriver): Promise<ActResult> {
  if (!initial.native || stamp(initial) !== action.stamp) return stale();
  let current = await io.read();
  if (!current.native || stamp(current) !== action.stamp) return stale();
  const fresh = async (): Promise<boolean> => {
    const view = await io.read();
    return !!view.native && stamp(view) === stamp(current);
  };
  const changed = async (accepts: (next: NativeObserved) => boolean = () => true): Promise<NativeObserved | undefined> => {
    for (let i = 0; i < 42; i++) {
      await io.sleep(120);
      const next = await io.read();
      if (stamp(next) === stamp(current)) continue;
      // Во время перерисовки пустой/неузнанный кадр не подтверждает действие.
      if (next.screen.kind === 'unknown') continue;
      if (!accepts(next)) continue;
      return next;
    }
  };
  const send = async (key: string, accepts?: (next: NativeObserved) => boolean): Promise<NativeObserved | undefined> => {
    if (!await fresh()) return;
    await io.send(key);
    return changed(accepts);
  };
  const success = (next: NativeObserved, historyChanged = false): ActResult => ({
    ok: true, screen: next.screen, ...(historyChanged ? { historyChanged: true } : {}),
  });
  if (action.op === 'control') {
    const key = current.native.keys[action.control];
    if (!key || !current.native.menu.controls.some((c) => c.id === action.control)) return stale();
    const changesHistory = current.native.historyChanged && !['back', 'left', 'right', 'tab', 'shift-tab', 'up', 'down'].includes(action.control);
    const stopTask = action.control === 'stop' ? current.native.stopTask : undefined;
    const accept = (view: NativeObserved): boolean => {
      if (stopTask !== undefined) return view.native?.menu.id === 'tasks-list' &&
        view.native.activeTasks !== undefined && !view.native.activeTasks.includes(stopTask);
      if (current.native?.menu.command === 'btw' && action.control === 'close') return view.screen.menu !== 'btw';
      return true;
    };
    const next = await send(key, accept);
    return next ? success(next, !!changesHistory && (next.screen.kind === 'idle' || next.screen.kind === 'working')) : stale();
  }
  if (action.op === 'input') {
    const field = current.native.menu.input;
    const input = current.native.input;
    if (!field || !input || !isNativeInput(action.text)) return stale();
    if (field.value === action.text) return success(current);
    if (field.value) {
      if (input.end) {
        if (!await fresh()) return stale();
        await io.send(input.end);
        // Перемещение курсора не меняет содержимого, но следующее нажатие снова проверит снимок.
      }
      const cleared = await send(input.clear);
      if (!cleared?.native || context(cleared) !== context(current) || cleared.native.menu.input?.value !== '') return stale();
      current = cleared;
    }
    if (!action.text) return success(current);
    if (!await fresh()) return stale();
    await io.paste(action.text);
    const next = await changed();
    return next?.native?.menu.input?.value === action.text && context(next) === context(current) ? success(next) : stale();
  }
  const navigation = current.native.navigation;
  if (!navigation) return stale();
  let index = selected(current);
  if (index < 0) return stale();
  if (current.native.focus === 'tabs') {
    const next = await send(navigation.down);
    if (!next?.native || next.native.focus !== 'list' || identity(current) !== identity(next) ||
        next.native.menu.id !== current.native.menu.id || next.native.scope !== current.native.scope?.replace(/:tabs$/, ':list')) return stale();
    current = next;
    index = selected(current);
  }
  if (action.op === 'move') {
    const next = await send(navigation[action.direction]);
    if (!next?.native || context(next) !== context(current)) return stale();
    return success(next);
  }
  const target = rows(current).findIndex((entry) => entry.key === action.option);
  if (target < 0) return stale();
  const list = identity(current);
  while (index !== target) {
    const step = target > index ? 1 : -1;
    const next = await send(step > 0 ? navigation.down : navigation.up);
    if (!next?.native || context(next) !== context(current) || identity(next) !== list || selected(next) !== index + step) return stale();
    current = next;
    index += step;
  }
  return success(current);
}

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWidgetState, normalizeWidgetState } from '../src/widget-state';
afterEach(()=>{localStorage.clear();vi.restoreAllMocks();});
describe('private scoped widget persistence',()=>{
  it('evicts only the excess session when reaching the session count limit',()=>{
    for(let i=0;i<65;i++)createWidgetState('agent',String(i)).set('/a',{modelContent:i});
    expect(Object.keys(localStorage).filter(k=>k.startsWith('termhub.widget.v1.'))).toHaveLength(64);
    expect(createWidgetState('agent','63').get('/a')).toMatchObject({modelContent:63});
  });
  it('restores only the matching agent, client, session and path',()=>{
    const store=createWidgetState('agent-a:client-a','session');
    expect(store.set('/a.html',{modelContent:{choice:'A'},privateContent:{secret:'private'}})).toBe(true);
    expect(createWidgetState('agent-a:client-a','session').get('/a.html')).toMatchObject({modelContent:{choice:'A'}});
    expect(createWidgetState('agent-b:client-a','session').get('/a.html')).toBeNull();
    expect(createWidgetState('agent-a:client-b','session').get('/a.html')).toBeNull();
    expect(createWidgetState('agent-a:client-a','other').get('/a.html')).toBeNull();
    expect(store.get('/b.html')).toBeNull();
    expect(store.context(['/a.html'])).toContain('choice');expect(store.context(['/a.html'])).not.toContain('private');
    store.clear('/a.html');expect(store.context(['/a.html'])).toBe('');
  });
  it('bounds UTF-8 bytes and rejects non-JSON/deep state',()=>{
    expect(()=>normalizeWidgetState({modelContent:'я'.repeat(9000)})).toThrow();
    expect(()=>normalizeWidgetState({modelContent:()=>{}})).toThrow();
    expect(()=>normalizeWidgetState({modelContent:Infinity})).toThrow();
    const nested:Record<string,unknown>={};nested.self=nested;expect(()=>normalizeWidgetState(nested)).toThrow();
  });
  it('keeps memory state when storage fails without leaking it into another session',()=>{
    vi.spyOn(localStorage,'setItem').mockImplementation(()=>{throw new Error('quota');});
    const store=createWidgetState('a','s');expect(store.set('/a',{modelContent:'x'})).toBe(false);expect(store.get('/a')).toMatchObject({modelContent:'x'});
    expect(createWidgetState('a','t').get('/a')).toBeNull();
  });
});

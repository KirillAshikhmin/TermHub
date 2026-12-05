import { createHash } from 'node:crypto';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'rollup/parseAst';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

import { splitClassicWorker, splitWorkerBootstrap } from '../build/sw-bootstrap';

const digest = (n: number): string => createHash('sha256').update(String(n)).digest('hex');
const padding = Array.from({ length: 80 }, (_, n) => `const padding${n}=${JSON.stringify(digest(n))};`).join('\n');
const split = (code: string) => splitClassicWorker(code, parseAst(code));

function execute(entry: string, parts: Array<{ fileName: string; code: string }>, globals: Record<string, unknown> = {}) {
  const context = vm.createContext({ ...globals });
  const files = new Map(parts.map((part) => [`./${part.fileName}`, part.code]));
  context.importScripts = (...urls: string[]) => {
    for (const url of urls) {
      expect(files.has(url), url).toBe(true);
      vm.runInContext(files.get(url)!, context, { filename: url });
    }
  };
  vm.runInContext(entry, context, { filename: 'sw.js' });
  return context;
}

describe('classic service worker bootstrap', () => {
  it('bounds every directly downloaded script in gzip and brotli bytes and hashes fragment content', () => {
    const result = split(padding + '\nglobalThis.answer=padding79;');
    expect(result.parts.length).toBeGreaterThan(1);
    expect(result.entry).toMatch(/^importScripts\(/);
    for (const code of [result.entry, ...result.parts.map((part) => part.code)]) {
      expect(gzipSync(code, { level: 9 }).length).toBeLessThanOrEqual(1024);
      expect(brotliCompressSync(code).length).toBeLessThanOrEqual(1024);
    }
    expect(execute(result.entry, result.parts).answer).toBe(digest(79));
    const changed = split(padding + '\nglobalThis.answer="changed";');
    expect(changed.entry).not.toBe(result.entry);
    for (const part of result.parts) expect(part.fileName).toMatch(/^assets\/sw-part-[a-f0-9]+\.js$/);
  });

  it('preserves hoisted functions, var initialization and shared const bindings across files', () => {
    const code = `const answer=first();globalThis.before=readLater();\n${padding}\nvar later=42;const suffix="ok";globalThis.result=[answer,second(),readLater()];function first(){return second()}function second(){return typeof suffix==="undefined"?"uninitialized":suffix}function readLater(){return later}`;
    // Первое выполнение second до const suffix — TDZ в исходном скрипте.
    expect(() => split(code)).toThrow(/lexical|initializ|forward/i);
    const supported = `const prefix="ok";const answer=first();globalThis.before=readLater();\n${padding}\nvar later=42;globalThis.result=[answer,second(),readLater()];function first(){return second()}function second(){return prefix}function readLater(){return later}`;
    const original = vm.createContext({});
    vm.runInContext(supported, original);
    const result = split(supported);
    const actual = execute(result.entry, result.parts);
    expect(actual.before).toBeUndefined();
    expect(JSON.stringify(actual.result)).toBe(JSON.stringify(original.result));
    expect(JSON.stringify(actual.result)).toBe('["ok","ok",42]');
  });

  it('keeps strict mode in each fragment', () => {
    const result = split(`"use strict";${padding}\nglobalThis.strict=function(){return this===undefined}();`);
    expect(execute(result.entry, result.parts).strict).toBe(true);
  });

  it.each(['import x from "other.js";', 'export const x=1;', 'async function load(){return import("other.js")}'])('rejects module dependencies instead of producing a broken classic worker: %s', (code) => {
    expect(() => split(code)).toThrow(/classic|import|export/i);
  });

  it('fails the build for an indivisible statement over the wire budget', () => {
    const code = `globalThis.payload=${JSON.stringify(Array.from({ length: 100 }, (_, n) => digest(n)).join(''))};`;
    expect(() => split(code)).toThrow(/statement.*1024|1024.*statement/i);
  });

  it('builds the actual worker in memory as classic importScripts and registers every handler', async () => {
    const output = await build({
      configFile: false, root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'silent',
      plugins: [splitWorkerBootstrap()],
      build: { write: false, minify: true, target: 'es2022', rollupOptions: {
        input: fileURLToPath(new URL('../src/sw.ts', import.meta.url)), output: { entryFileNames: 'sw.js' },
      } },
    });
    if (Array.isArray(output) || !('output' in output)) throw new Error('unexpected build output');
    const entry = output.output.find((file) => file.fileName === 'sw.js');
    expect(entry?.type).toBe('chunk');
    if (entry?.type !== 'chunk') return;
    const parts = output.output.filter((file) => file.fileName.startsWith('assets/sw-part-')).map((file) => ({
      fileName: file.fileName, code: file.type === 'asset' ? String(file.source) : file.code,
    }));
    expect(parts.length).toBeGreaterThan(1);
    for (const code of [entry.code, ...parts.map((part) => part.code)]) expect(gzipSync(code, { level: 9 }).length).toBeLessThanOrEqual(1024);
    const handlers = new Map<string, (event: unknown) => void>();
    execute(entry.code, parts, {
      self: {
        location: { origin: 'https://relay.example.com' }, registration: { scope: 'https://relay.example.com/' },
        addEventListener: (name: string, callback: (event: unknown) => void) => handlers.set(name, callback),
      },
      URL, Response, AbortController, setTimeout, clearTimeout, fetch: async () => Response.json({ chunked: true }),
    });
    expect([...handlers.keys()]).toEqual(['install', 'activate', 'message', 'fetch', 'push', 'notificationclick']);
    let response: Promise<Response> | undefined;
    handlers.get('fetch')!({ request: new Request('https://relay.example.com/__sw-chunked'), respondWith: (value: Promise<Response>) => { response = value; } });
    expect(await (await response!).text()).toBe('ok');
  });
});

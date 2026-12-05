import type { Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { gzipSync, brotliCompressSync } from 'node:zlib';

interface Statement { type: string; start: number; end: number }
interface Program { body: readonly unknown[] }
type Node = Statement & Record<string, unknown>;
interface WorkerParts { entry: string; parts: Array<{ fileName: string; code: string }> }
export const WORKER_WIRE_BUDGET = 1024;

function children(node: Node): Node[] {
  return Object.values(node).flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value): value is Node => !!value && typeof value === 'object' && typeof value.type === 'string');
}

function names(pattern: Node): string[] {
  if (pattern.type === 'Identifier') return [pattern.name as string];
  if (pattern.type === 'Property') return names(pattern.value as Node);
  if (pattern.type === 'AssignmentPattern') return names(pattern.left as Node);
  return children(pattern).flatMap(names);
}

function wireBytes(code: string): number {
  return Math.max(gzipSync(code, { level: 9 }).length, brotliCompressSync(code).length);
}

/** importScripts разделяет realm, но не поднимает объявления из будущего файла.
 *  Функции и var поднимаем заранее; опасные обращения к будущим let/const отклоняем. */
export function splitClassicWorker(code: string, program: Program): WorkerParts {
  const body = program.body as Node[];
  if (body.some((node) => !Number.isInteger(node.start) || !Number.isInteger(node.end))) throw new Error('Worker parser must provide statement offsets');
  const functions = new Map<string, Node>();
  const lexical = new Map<string, number>();
  const vars = new Set<string>();
  const inspect = (node: Node, global = true): void => {
    if (/^(?:Import|Export)/.test(node.type) || node.type === 'MetaProperty') throw new Error('Service worker must remain classic: no import/export');
    if (global && node.type === 'VariableDeclaration' && node.kind === 'var') {
      for (const declaration of node.declarations as Node[]) for (const name of names(declaration.id as Node)) vars.add(name);
    }
    const nested = /Function|Class/.test(node.type);
    for (const child of children(node)) inspect(child, global && !nested);
  };
  body.forEach((node, index) => {
    inspect(node);
    if (node.type === 'FunctionDeclaration') functions.set((node.id as Node).name as string, node);
    if (node.type === 'VariableDeclaration' && node.kind !== 'var') {
      for (const declaration of node.declarations as Node[]) for (const name of names(declaration.id as Node)) lexical.set(name, index);
    }
    if (node.type === 'ClassDeclaration') lexical.set((node.id as Node).name as string, index);
  });
  const eager = (node: Node, at: number, calls: Set<string>): void => {
    if (/Function/.test(node.type)) return;
    if (node.type === 'Identifier' && (lexical.get(node.name as string) ?? -1) > at) {
      throw new Error(`Service worker forward lexical initialization: ${node.name}`);
    }
    if (node.type === 'CallExpression' && (node.callee as Node).type === 'Identifier') {
      const name = (node.callee as Node).name as string;
      if (functions.has(name) && !calls.has(name)) {
        const nested = new Set(calls).add(name);
        eager(functions.get(name)!.body as Node, at, nested);
      }
    }
    if (node.type === 'MemberExpression' && !node.computed) return eager(node.object as Node, at, calls);
    if (node.type === 'Property' && !node.computed) return eager(node.value as Node, at, calls);
    for (const child of children(node)) eager(child, at, calls);
  };
  body.forEach((node, index) => eager(node, index, new Set()));
  const strict = body.some((node) => node.directive === 'use strict') ? '"use strict";\n' : '';
  const statements = [
    ...body.filter((node) => node.type === 'FunctionDeclaration').map((node) => code.slice(node.start, node.end)),
    ...(vars.size ? [`var ${[...vars].join(',')};`] : []),
    ...body.filter((node) => node.type !== 'FunctionDeclaration' && node.directive !== 'use strict').map((node) => code.slice(node.start, node.end)),
  ];
  const parts: WorkerParts['parts'] = [];
  const emit = (source: string): void => {
    const hash = createHash('sha256').update(source).digest('hex').slice(0, 20);
    parts.push({ fileName: `assets/sw-part-${hash}.js`, code: source });
  };
  let current = strict;
  for (const statement of statements) {
    if (wireBytes(strict + statement + '\n') > WORKER_WIRE_BUDGET) {
      throw new Error(`Service worker statement exceeds ${WORKER_WIRE_BUDGET} compressed bytes; split the source function`);
    }
    const next = current + statement + '\n';
    if (wireBytes(next) > WORKER_WIRE_BUDGET && current !== strict) {
      emit(current);
      current = strict + statement + '\n';
    } else current = next;
  }
  if (current !== strict) emit(current);
  const entry = `importScripts(${parts.map((part) => JSON.stringify('./' + part.fileName)).join(',')});\n`;
  if (wireBytes(entry) > WORKER_WIRE_BUDGET) throw new Error('Service worker bootstrap exceeds compressed wire budget');
  return { entry, parts };
}

export function splitWorkerBootstrap(): Plugin {
  return {
    name: 'termhub-split-worker-bootstrap', apply: 'build', enforce: 'post',
    generateBundle(_options, bundle) {
      const worker = bundle['sw.js'];
      if (!worker || worker.type !== 'chunk') return;
      const result = splitClassicWorker(worker.code, this.parse(worker.code));
      worker.code = result.entry;
      worker.map = null;
      for (const part of result.parts) this.emitFile({ type: 'asset', fileName: part.fileName, source: part.code });
    },
  };
}

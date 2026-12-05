import { expect, it } from 'vitest';
import { build } from 'vite';
import { fileURLToPath } from 'node:url';

it('emits the microphone worklet as a same-origin file allowed by production CSP', async () => {
  const result = await build({
    configFile: false, root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'silent',
    build: { write: false, minify: false, rollupOptions: { input: fileURLToPath(new URL('../src/voice-audio.ts', import.meta.url)), preserveEntrySignatures: 'strict' } },
  });
  if (!('output' in result)) throw new Error('unexpected build');
  const worklet = result.output.find((file) => file.type === 'asset' && file.fileName.includes('voice-worklet'));
  expect(worklet).toBeDefined();
  expect(result.output.filter((file) => file.type === 'chunk').map((file) => file.code).join('\n')).not.toContain('data:text/javascript');
});

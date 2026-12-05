#!/usr/bin/env node
// Наблюдатель не должен мешать Claude: ни stdout/stderr, ни отказа хода.
const timeout = setTimeout(() => process.exit(0), 2500);
try {
  const { runClaudeHook } = await import('../dist/agent-hooks.js');
  await runClaudeHook(process.argv.slice(2));
} catch {
  // В том числе обновление пакета между подготовкой настроек и вызовом hook.
} finally {
  clearTimeout(timeout);
  process.exit(0);
}

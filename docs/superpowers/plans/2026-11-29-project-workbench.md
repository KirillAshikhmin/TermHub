# Project Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Выпустить пункты 6, 9, 2, 4 и укрепление очереди/состояний агентов.
**Architecture:** Серверный WorkbenchService + отдельный review-baseline сервис, коррелированный RPC LAN/E2E, PWA project/offline экраны. Структурированные события дополняют live screen.
**Tech Stack:** Existing Node 22+, TypeScript, vanilla DOM, tmux, IndexedDB, Vitest.
**Spec:** docs/superpowers/specs/2026-11-29-project-workbench-design.md

## Global Constraints

- Работа в main, без commit/push, прежнее dirty tree сохранить.
- Гости не получают workbench; права проверяются до файлов/процессов.
- UI ru/en через i18n; локальные секретные данные 0600/0700, атомарные записи.
- API не кэшируется service worker; офлайн-переход не создаёт live transport.
- Нет автоматического запуска команд, replay отправки, отката файлов или resume другой беседы.
- Регрессии RED→GREEN, тесты tmux только termhub-test-*; общий прогон и деплой.

## Review Focus

- Два устройства редактируют workspace/задачу — второй получает conflict.
- В очереди столько же, но текст другой — ни одной клавиши.
- Одноимённые сессии на разных серверах — отдельные drafts/cache.
- Проект уже имел изменения до задачи — review отделяет их и не уничтожает.
- Перезапуск/смена transcript/потеря hook — старое состояние не становится текущим.

### Task 1: Shared contracts and persistent workbench

**Files:** protocol/src/workbench.ts; agent/src/workbench.ts; agent/src/workbench-request.ts; agent/src/sessions.ts; agent/src/agent-transcript.ts; agent/test/workbench.test.ts.
**Interfaces:** WorkbenchRequest/WorkbenchResult typed action union; WorkbenchService.handle(request), constructor dataDir/roots/sessions/locateResume; saved stable session IDs and layout; persisted projects/tasks/workspaces with revisions. SessionService.startSaved(root,subpath,preset,resume,tag) safe argv. Root owns transport adapters.
- [x] Tests: atomic persistence, conflicts, containment, resume IDs, same-name collision, repeated restore, per-entry failure.
- [x] Implement store/project/task CRUD, save/inspect/restore/delete workspaces, exact resume resolution.
- [x] Run focused tests and report integration interface.

### Task 2: Offline storage and draft recovery

**Files:** web/src/offline-store.ts; web/src/offline.ts; web/src/draft-store.ts; associated tests. Root wires main/remote/chat/composer/routes/i18n.
**Interfaces:** scoped identity helper, save/list/read/remove/purge snapshots; mountOffline(root) teardown; DraftStore text/files/pending attempt with stable key, explicit recovery. Full signatures documented in exported TS types.
- [x] Tests: quota/storage denial, scope separation, selected window completeness, refresh without network, pending attempt reload.
- [x] Implement opt-in snapshots and read-only renderer, scoped drafts/pending recovery.
- [x] Run focused tests; list root wiring precisely.

### Task 3: Queue identity and structured activity

**Files:** protocol/src/chat.ts; agent/src/chat-request.ts; agent/src/agent-live.ts; agent/src/agent-runtime.ts; agent/src/agent-hooks.ts; tests. Root wires composer/chat-live UI and session hook launch integration.
**Interfaces:** ScreenState.queueStamp; unqueue/send-now stamp; LiveState.activity metadata independent of screen; structuredActivity(ctx) bounded reader; per-launch Claude hook options/handler.
- [x] Tests: equal-length changed queue, wrong pane/provider, missing stamp, fresh matching stamp, lifecycle rotations, stale events, question authority.
- [x] Implement queue check and actual structured runtime sources, read-only App Server compatibility findings.
- [x] Run focused agent/protocol tests and provide integration hooks.

### Task 4: Git review snapshots

**Files:** agent/src/project-review.ts; agent/test/project-review.test.ts; protocol workbench review types.
**Interfaces:** capture(project) -> baseline ID; review(baselineId) -> changed files and metadata; diff(baselineId,file) -> unified patch + limited/binary reason. Store per-task baseline privately; workbench request handler binds project/task identity.
- [x] Real git fixture tests: dirty initial tree, new commit, added/deleted/renamed file, binary/oversize, outside path/symlink.
- [x] Implement bounded private baseline and read-only review without changing worktree/index.
- [x] Verify differences against hand-written fixtures and no user file changes.

### Task 5: Transports, project home, saved layout, review UX

**Files:** protocol frames/capabilities; agent server/relay-link/cli; web api/transport/relay-transport/routes/main/remote; web projects.ts/project-review.ts/workbench.css; i18n; tests.
**Interfaces:** Frame Workbench=54/WorkbenchResult=55; POST /api/workbench; Transport.workbench(request), correlated id; capability workbench. #/projects and #/project/<id>, #/offline handled in both modes.
- [x] Test LAN/relay requests, timeout/revocation/guest denial before workbench invocation.
- [x] Implement project cards/forms/tasks; save/restore preview and layout mapping; launch presets; review comments/prompt preview with explicit send.
- [x] Wire offline buttons/boot/purge/draft recovery and activity/queue-stamp consumers.
- [x] UI tests for conflicts, partial restore, stale review/scope changes, blocked offline sends.

### Task 6: Review and release

- [x] Fresh independent review of combined changes versus the spec; fix material findings with regressions.
- [x] npx vitest run; e2e.full.test.ts if not covered; npx tsc -p packages/web/tsconfig.json --noEmit; npm run build; git diff --check.
- [x] Isolated browser desktop/390px and network-offline scenarios; isolated tmux restore.
- [x] Update docs/PROGRESS; restart local agent when agent changes; deploy VPS; health + static SHA check.

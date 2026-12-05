# Workspace Autosave Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development for implementation and independent review. Controller owns final acceptance and release together with /resume.

**Goal:** Восстановить сессии и раскладку после внезапного выключения без предварительного ручного сохранения.
**Architecture:** Agent-owned automatic checkpoint and protected recovery copy reuse Workbench persistence and exact session launch; visible owner browser supplies layout through existing authenticated RPC.
**Tech Stack:** Existing TypeScript, vanilla DOM, Vitest, isolated tmux.
**Spec:** docs/superpowers/specs/2026-11-30-workspace-autosave-design.md

## Global Constraints

- Current main, no commit/push, preserve existing dirty work and ongoing /resume fixes.
- No input or test actions in working user tmux sessions. Isolated termhub-test-* only.
- No automatic process start; default explicit Restore all, unless user answers otherwise.
- Atomic durable private storage, server-controlled resume/cwd/preset, owner-only RPC and new autosave capability.
- Automatic maximum 256 sessions; manual existing limit remains unchanged. ru/en UI.

## Review Focus

- Empty reboot/repeated restart/new sessions cannot erase pre-crash recovery.
- Partial/transient failure and unsupported programs cannot silently erase saved sessions.
- Explicit close while running must not resurrect on next ordinary restart; complete unexpected tmux loss remains recoverable.
- /resume and /new change live identity, while failure to resolve must not destroy the last useful saved identity.
- Delayed layout callbacks, relay switch, hidden tabs/guest, and partial restore must not overwrite another source or lose successful entries.

### Task 1: Automatic checkpoint and restore UI end to end

**Files:** protocol/{workbench,capabilities}.ts; agent/{workbench,workbench-request,sessions,cli}.ts; focused new autosave modules permitted; web/{main,dashboard,projects,workbench-layout,session-sort,view-pref,split,i18n}.ts; related styles and tests.
**Interfaces:** Extend existing WorkbenchRequest/Result with typed automatic snapshot/layout/restore/dismiss operations and optional list metadata. Implementer records exact contract in report before review. Use existing workspace inspection/restore shapes and transport.workbench.

- [x] Write RED regressions for crash recovery, restart durability, concurrent/partial state and privacy/validation.
- [x] Implement serialized automatic snapshots + protected recovery, lifecycle/timer capture, exact resume updates, diagnostics and bounded retention. Reuse existing fsync save and launch matching.
- [x] Write RED UI tests for layout capture and recovery actions; implement owner-visible controller and dashboard/projects controls, ru/en strings.
- [x] Test stale source switch, no-connect/guest, active split/order/views, restore partial failures and retries.
- [x] Run focused tests and agent/web tsc; self-review. Save task report and diff from own baseline; no deployment by implementer.

### Task 2: Review and release

- [x] Independent spec/quality review; material fixes with regressions.
- [x] Isolated persistence/tmux and browser desktop/390px acceptance; final /resume acceptance.
- [x] Full tests, tsc/build, diff check; bilingual docs and progress updated.
- [x] Restart local agent and deploy authorized VPS; verify health, automatic snapshot exists without manual save, and deployed static matches local.

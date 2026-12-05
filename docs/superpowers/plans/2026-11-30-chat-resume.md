# Chat Resume Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development for implementation and independent review; controller owns real-screen acceptance and release.

**Goal:** Полный цикл `/resume` в нативной карточке чата Codex/Claude.
**Architecture:** Recognized screen data + stamped ChatAction over existing LAN/E2E act; web native menu card, existing transcript reset.
**Tech Stack:** Existing TypeScript / vanilla DOM / Vitest / isolated tmux.
**Spec:** docs/superpowers/specs/2026-11-30-chat-resume-design.md

## Global Constraints

- Current main, no commit/push; preserve prior dirty work. Task baseline: /private/tmp/termhub-resume-baseline-path.
- No prompts or keystrokes in user sessions. Tests use termhub-test-* only. Do not spawn subagents from implementation worker.
- Screen is action authority; fresh menu stamp before mutations; safe argv/paste, no shell interpolation.
- ru/en i18n, preserve search focus/draft during polls, no automatic retry/selection.
- Real-screen snapshots sanitized before adding to repository.

## Review Focus

- Late search results/reordering while selection moves: no wrong Enter.
- Same menu in a different pane/provider or closed menu: no keys.
- Empty search state and Escape clearing rather than exiting: cancel closes safely.
- Narrow/truncated/unsupported menu: safe fallback; no false parsing of old transcript text.
- Poll/reconnect/read-only states: draft/focus retained, stale or offline controls inactive; chosen transcript replaces old history.

### Task 1: Implement and test /resume end to end

**Files:** protocol/src/chat.ts; agent/src/{agent-screen,agent-live,chat-request}.ts (new focused parser/action modules allowed); web/src/{chat-live,chat,chat-composer,i18n}.ts and relevant CSS; associated protocol/agent/web tests and sanitized screen fixtures.
**Interfaces:** ScreenState.resume with menu='resume'; ChatAction.kind='resume', op select/search/move/cancel, stamp mandatory. Entry fields key/label/meta?/selected?; search query string, canClear boolean, summary optional. API uses existing act frames and owner/write authorization.

- [x] Write regression tests from measured screens and run RED; query controls must reflect actual footer.
- [x] Implement bounded parsing and context-bound menu stamp, action parsing, safe movement/search/select/cancel. Verify each arrow and immediately before Enter; reject stale/reordered menu, invalid controls/query.
- [x] Render native `.th-resume` card in live question slot; explicit search submit, prev/next, entry buttons, cancel. Preserve edited search on poll and disable disconnected/read-only/busy actions.
- [x] Verify command opens card, explicit terminal remains usable, choice refreshes/resets transcript through existing feed path. Add regressions for missing/late cursor switches as needed.
- [x] Focused tests/typechecks and self-review; write report to task workspace. No commits, deploy or real tmux actions by implementer.

### Task 2: Independent review and release

- [x] Independent spec/quality review of task diff against filesystem baseline; fix material findings with regressions.
- [x] Real isolated Codex/Claude picker search/navigation/cancel, browser desktop/390px and history switch; cleanup test server.
- [x] Full suite, web tsc, build, diff check; update docs/progress.
- [x] Restart local agent, deploy authorized VPS, health and static SHA/public cold boot verification.

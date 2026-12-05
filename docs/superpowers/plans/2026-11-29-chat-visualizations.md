# Chat Visualizations Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans. Work in the existing checkout; repository rules require main and forbid unsolicited commits.

**Goal:** Render Codex visualize markers as interactive HTML in TermHub chat.
**Architecture:** Existing authenticated fileRead transport plus an opaque-origin iframe with a dedicated static response CSP. Markdown stays DOM-based; visualization HTML never enters the parent DOM.
**Tech Stack:** TypeScript, vanilla DOM, Vite, Vitest, Node HTTP.
**Spec:** ../specs/2026-11-29-chat-visualizations-design.md

## Global Constraints

- Existing file roots and guest permissions remain authoritative.
- Main application CSP must not allow inline script or third-party scripts.
- UI strings in ru/en; no commits or pushes.
- Use the actual Integrator1 artifact for browser acceptance without changing that session.

## Review Focus

- Literal markers in code and malformed/truncated markers remain readable.
- A path with spaces/Unicode is passed intact; forbidden paths never become URLs.
- Opaque iframe cannot reach parent storage, DOM or authenticated APIs.
- Loading, failed reads, reconnect, message removal and teardown release listeners/frames.
- Small viewport and changing content keep controls reachable.

### Task 1: Markdown markers and chat renderer

- [x] Add failing tests to chat-render and a visualization lifecycle suite.
- [x] Implement marker substitution preserving markdown/code, lazy file loading, isolated frame creation, bounded messages, retry and teardown.
- [x] Wire into feed/chat; add localized controls and responsive styles.
- [x] Run focused web tests and typecheck.

### Task 2: Sandbox runtime and delivery

- [x] Add failing HTTP tests for the sandbox response and SW strategy.
- [x] Add shared CSP policy, standalone sandbox HTML/runtime, server response handling and SW passthrough.
- [x] Verify actual artifact interactions, mobile layout and isolation in browser.
- [x] Run full tests, build, review, update PROGRESS and restart local agent.
- [x] Deploy existing relay after explicit user approval and verify the published runtime.

## Execution record

- Initial worktree clean at 5e8735b. Existing native file transport supports HTML as text (1 MiB limit). No changes to file protocol required.
- Graphify graph absent; ast-index unavailable within sandbox; inspected source with rg.

- Verification: 2694 tests in 159 files passed (`npx vitest run --maxWorkers=4`); complete build and web TypeScript passed. One preceding full run got an empty HTTP response in the existing relay bypass loader test; the isolated file (14 tests) and the final full suite passed.
- Chromium acceptance: actual Integrator1 HTML; room/slope/lights/actions work at desktop and 390 px; body width equals viewport; height is adjusted. Parent DOM, storage and API access are denied.
- Review: two findings fixed with red/green tests (async code highlighting and local-link labels). Final review has no important findings.
- Local LaunchAgent restarted. Real Integrator1 chat checked through history search: visualization rendered, interactions work, selected lights survive Reload. Working terminal actions were blocked by the test browser.
- VPS dry-run initially rejected by automatic approval review; user then explicitly approved upload and deployment. Source transfer, Docker build and existing compose service restart completed. Container is healthy and the agent reconnected. Published main bundle matches local `main-DaW_Ngy6.js`; sandbox HTML SHA-256 matches source and the deployed container. Dedicated sandbox CSP and unchanged main-page CSP verified over HTTPS through the existing tunnel.
- Public-origin Chromium acceptance passed: the deployed iframe sends ready/size messages, executes HTML and preserves state after a button click. A fresh direct curl connection stalled mid-body (the VPS network restriction is already documented); the browser test and HTTPS through the existing SSH tunnel returned the complete runtime.

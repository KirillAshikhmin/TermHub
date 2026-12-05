# Native commands implementation plan

> **For agentic workers:** Use superpowers:executing-plans; independent CLI measurements use dispatching-parallel-agents. No commits in this repository without explicit user request.

**Goal:** Все согласованные команды доступны нативно в чате Codex/Claude.
**Architecture:** Расширение существующих ScreenState/ChatAction, чистый разбор измеренных меню, проверяемые операции и единая web-карточка.
**Tech Stack:** TypeScript, vanilla DOM, Vitest, существующие LiveSources и tmux.
**Spec:** docs/superpowers/specs/2026-12-03-native-commands-design.md

## Global Constraints

- Не трогать рабочие tmux-сессии; пробы только termhub-test-*.
- Не менять пользовательские настройки CLI при пробах.
- Не коммитить/пушить; не удалять существующую статику и чужие правки.
- Все надписи приложения ru/en; текст CLI показывается как получен.
- Неузнанное меню не получает клавиш по догадке.

## Review Focus

- Меню сменилось между кликом и очередной клавишей: остановка до действия.
- Тот же текст в другом процессе/панели: чужой снимок не подтверждает операцию.
- Поздний poll или ack после смены беседы: не возвращает старую историю.
- Узкий экран, длинные строки, пустой список: доступны отмена и все штатные действия.
- Read-only/offline/reconnect: не вызывает действие и не повторяет его автоматически.

### Task 1: Снимки, контракт и распознавание

Files: protocol/src/chat.ts; agent/src/agent-native.ts; agent/src/agent-screen.ts; agent/test/agent-native.test.ts; fixtures/screens/*/native-*.
Interfaces: NativeCommand, ScreenNative, NativeAction; readNative(lines, agent) -> NativeSnapshot | undefined; snapshot хранит публичную карточку и приватные измеренные клавиши.
- [x] Снять реальные меню обоих CLI и записать переходы.
- [x] Написать и запустить failing-тесты распознавания/валидации, включая ложные заголовки в переписке и изменённые footer.
- [x] Добавить типы, чистый ограниченный parser и подключение к readScreen.
- [x] Проверить parser и существующие agent-screen/protocol tests.

### Task 2: Проверенные действия и смена беседы

Files: agent/src/agent-live.ts; agent/src/chat-request.ts; agent/test/agent-native-actions.test.ts; agent/test/chat-request.test.ts.
Interfaces: command/native через существующий act, LiveState.nativeCommands; ActResult.historyChanged для подтверждённой смены истории.
- [x] Failing tests: открытие команды, выбор/подтверждение/поля, stale, другой процесс, неизменившийся экран, идемпотентность new/fork, запрет неподдерживаемых команд.
- [x] Реализовать операции с повторным чтением перед каждой клавишей и проверкой результата.
- [x] Проверить агентские тесты и оба транспортных маршрута.

### Task 3: Нативные карточки и входы web

Files: web/src/chat-native.ts; web/src/chat-live.ts; web/src/chat.ts; web/src/i18n.ts; web/src/theme.css; web/test/chat-native.test.ts; web/test/chat-live.test.ts.
Interfaces: mountNative(host, act) update(ScreenNative, disabled), teardown; nativeCommands задаёт команды launcher; historyChanged сбрасывает feed через существующий resume lifecycle.
- [x] Failing tests: карточки, команды, поля, read-only/offline, stale DOM, desktop/mobile, поздний poll и смена истории.
- [x] Реализовать renderer и интеграцию, сохранить черновики и прежний fallback.
- [x] Проверить web tests/tsc, браузер desktop/390px.

### Task 4: Приёмка и выпуск

- [x] Независимое итоговое ревью конкретного diff этой задачи и устранение существенных замечаний.
- [x] Полные npm test, npm run build, web tsc; результат записать.
- [x] Обновить документацию/PROGRESS, перезапустить локальный агент.
- [x] Выкладка исходников и проверенной web-сборки на разрешённый VPS; перезапуск только relay, healthz и SHA-256 статики.

import { describe, it, expect } from 'vitest';
import { findSessionId, isExistingSessionName, isSessionEndedError } from '../src/tmux-session.js';

describe('подтверждённое завершение сессии', () => {
  it.each([
    { code: 1, stderr: "can't find session: work" },
    { status: 1, stderr: Buffer.from('no server running on /tmp/test') },
    { code: 1, stderr: 'error connecting to /tmp/test (No such file or directory)' },
  ])('узнаёт отсутствие сессии/сервера: %j', (error) => {
    expect(isSessionEndedError(error)).toBe(true);
  });
  it.each([
    null, undefined, new Error('Session not found: work'),
    { code: 'ENOENT', stderr: 'no server running' },
    { code: 1, stderr: 'permission denied' },
    { code: 1, stderr: "can't find pane: %1" },
    { code: 1, killed: true, stderr: 'no server running' },
    { status: 1, signal: 'SIGTERM', stderr: 'no server running' },
  ])('не скрывает настоящую ошибку: %j', (error) => {
    expect(isSessionEndedError(error)).toBe(false);
  });
});

describe('literal session identity', () => {
  const rows = '$1\tother\n$2\t$1\n$3\tsprut.app\n$4\tsprut.app1\n';
  it('does not interpret IDs, prefixes or patterns in names', () => {
    expect(findSessionId(rows, '$1')).toBe('$2');
    expect(findSessionId(rows, 'sprut.app')).toBe('$3');
    for (const name of ['sprut', '*', '=other', 'missing']) expect(() => findSessionId(rows, name)).toThrow();
  });
  it('rejects controls and accepts long Unicode labels', () => {
    for (const name of ['', 'a\nb', 'a\tb', 'a\0b']) expect(isExistingSessionName(name)).toBe(false);
    expect(isExistingSessionName('проект '.repeat(40))).toBe(true);
  });
});

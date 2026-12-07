import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VoiceAgent, VoiceFailure, VoiceProvider } from '@termhub/protocol/voice';

const exec = promisify(execFile);
export class VoiceError extends Error {
  constructor(readonly reason: VoiceFailure) { super(reason); }
}
export interface VoiceCredential { token: string; account?: string }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function credentialsFromJson(agent: VoiceAgent, raw: unknown, now = Date.now()): VoiceCredential {
  const root = object(raw);
  const data = object(agent === 'codex' ? root.tokens : root.claudeAiOauth);
  const token = agent === 'codex' ? data.access_token : data.accessToken;
  if (typeof token !== 'string' || !token || token.length > 32_768 || /[\r\n]/.test(token)) throw new VoiceError('login');
  let expiry = agent === 'claude' && typeof data.expiresAt === 'number' ? data.expiresAt : undefined;
  if (expiry === undefined) {
    try {
      const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());
      if (typeof claims.exp === 'number') expiry = claims.exp * 1000;
    } catch { /* Не все OAuth-токены являются JWT. */ }
  }
  if (expiry !== undefined && expiry <= now + 5000) throw new VoiceError('login-expired');
  const account = agent === 'codex' && typeof data.account_id === 'string' && !/[\r\n]/.test(data.account_id) ? data.account_id : undefined;
  return { token, ...(account ? { account } : {}) };
}

async function jsonFile(file: string): Promise<unknown> {
  const handle = await fs.open(file, 'r');
  try {
    if ((await handle.stat()).size > 1024 * 1024) throw new VoiceError('login');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

const deepSeekBase = (value: unknown): boolean => typeof value === 'string'
  && /^https:\/\/api\.deepseek\.com(?:\/anthropic)?\/?$/i.test(value);

function deepSeekKey(value: unknown): VoiceCredential {
  if (typeof value !== 'string' || value.length > 1024 || !/^sk-[A-Za-z0-9_-]+$/.test(value) || /^sk-(?:ant|proj|svcacct)-/.test(value)) {
    throw new VoiceError('deepseek-key');
  }
  return { token: value };
}

/** Ключ авторизации GigaChat (Basic-строка из личного кабинета либо Client ID + Client
 *  Secret). Диктовка GigaChat ходит на официальный API Сбера, а не на сторонний сервис. */
function gigachatKey(): VoiceCredential {
  const ready = process.env.GIGACHAT_AUTHORIZATION_KEY;
  if (typeof ready === 'string' && ready !== '' && ready.length <= 1024 && !/[\r\n]/.test(ready)) return { token: ready };
  const id = process.env.GIGACHAT_CLIENT_ID;
  const secret = process.env.GIGACHAT_CLIENT_SECRET;
  if (typeof id === 'string' && id !== '' && id.length <= 256 && !/[\r\n]/.test(id) &&
      typeof secret === 'string' && secret !== '' && secret.length <= 256 && !/[\r\n]/.test(secret)) {
    return { token: Buffer.from(`${id}:${secret}`).toString('base64') };
  }
  throw new VoiceError('gigachat-key');
}

async function deepSeekCredential(): Promise<VoiceCredential> {
  if (process.env.DEEPSEEK_API_KEY) return deepSeekKey(process.env.DEEPSEEK_API_KEY);
  if (process.env.ANTHROPIC_BASE_URL) {
    if (!deepSeekBase(process.env.ANTHROPIC_BASE_URL)) throw new VoiceError('deepseek-endpoint');
    const token = process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY;
    if (token) return deepSeekKey(token);
  }
  // Источник адреса и ключа один. Настройки из каталога проекта не читаем.
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const settings = object(await jsonFile(path.join(dir, 'settings.json')));
  const env = object(settings.env);
  if (!deepSeekBase(env.ANTHROPIC_BASE_URL)) throw new VoiceError('deepseek-endpoint');
  const token = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
  if (token) return deepSeekKey(token);
  // Файловый apiKeyHelper Claude: читаем только один приватный файл без запуска shell.
  const helper = typeof settings.apiKeyHelper === 'string' && /^(?:\/bin\/)?cat\s+(\/[\w./-]+)$/.exec(settings.apiKeyHelper);
  if (!helper) throw new VoiceError('deepseek-key');
  const file = await fs.realpath(helper[1]!);
  if (!file.startsWith(await fs.realpath(os.homedir()) + path.sep)) throw new VoiceError('deepseek-key');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 1024) throw new VoiceError('deepseek-key');
    return deepSeekKey((await handle.readFile('utf8')).trim());
  } finally { await handle.close(); }
}

export async function readVoiceCredential(agent: VoiceProvider): Promise<VoiceCredential> {
  try {
    if (agent === 'deepseek') return await deepSeekCredential();
    if (agent === 'gigachat') return gigachatKey();
    if (agent === 'codex') return credentialsFromJson(agent, await jsonFile(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json')));
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return credentialsFromJson(agent, { claudeAiOauth: { accessToken: process.env.CLAUDE_CODE_OAUTH_TOKEN } });
    const dir = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
    let raw: unknown;
    if (process.platform === 'darwin') {
      const suffix = process.env.CLAUDE_CONFIG_DIR ? `-${createHash('sha256').update(dir).digest('hex').slice(0, 8)}` : '';
      try {
        const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-a', os.userInfo().username, '-w', '-s', `Claude Code-credentials${suffix}`], { timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' });
        raw = JSON.parse(stdout);
      } catch { /* Штатный файловый store нужен Linux и fallback самого CLI. */ }
    }
    return credentialsFromJson(agent, raw ?? await jsonFile(path.join(dir, '.credentials.json')));
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    throw new VoiceError(agent === 'deepseek' ? 'deepseek-key' : agent === 'gigachat' ? 'gigachat-key' : 'login');
  }
}

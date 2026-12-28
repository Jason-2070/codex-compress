import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProxyConfig } from './types.js';

export type PersistedSettings = Partial<
  Pick<
    ProxyConfig,
    | 'upstreamBaseUrl'
    | 'upstreamApiKey'
    | 'upstreamModel'
    | 'turnLimit'
    | 'keepRecentTurns'
    | 'enableRemoteCompact'
    | 'compactModel'
    | 'requestTimeoutMs'
  >
>;

export interface SavePersistedSettingsOptions {
  clearUpstreamApiKey?: boolean;
  clearCompactModel?: boolean;
  clearUpstreamModel?: boolean;
}

/**
 * Resolves the default settings.json path.
 * When backupDir ends with `backups`, places `settings.json` alongside `backups/`.
 * Otherwise defaults to `~/.codex-compress/settings.json`.
 */
export function defaultSettingsPath(backupDir?: string): string {
  if (backupDir && backupDir.trim() !== '') {
    const normalized = backupDir.replace(/[\\/]+$/, '');
    if (path.basename(normalized) === 'backups') {
      return path.join(path.dirname(normalized), 'settings.json');
    }
  }
  return path.join(os.homedir(), '.codex-compress', 'settings.json');
}

/**
 * Masks an API key for safe display in the UI / admin API.
 * Returns `null` if empty/undefined, `'****'` for short keys (<= 8 chars),
 * or `<prefix3>****<last4>` (e.g. `sk-****1234`).
 */
export function maskApiKey(key: string | undefined): string | null {
  if (!key || key.trim() === '') {
    return null;
  }
  if (key.length <= 8) {
    return '****';
  }
  return `${key.slice(0, 3)}****${key.slice(-4)}`;
}

function sanitizePersistedObject(raw: unknown): PersistedSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const out: PersistedSettings = {};

  if (typeof obj.upstreamBaseUrl === 'string' && obj.upstreamBaseUrl.trim() !== '') {
    out.upstreamBaseUrl = obj.upstreamBaseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof obj.upstreamApiKey === 'string' && obj.upstreamApiKey !== '') {
    out.upstreamApiKey = obj.upstreamApiKey;
  }
  if (typeof obj.upstreamModel === 'string' && obj.upstreamModel.trim() !== '') {
    out.upstreamModel = obj.upstreamModel.trim();
  }
  if (typeof obj.turnLimit === 'number' && Number.isFinite(obj.turnLimit) && obj.turnLimit >= 1) {
    out.turnLimit = Math.floor(obj.turnLimit);
  }
  if (
    typeof obj.keepRecentTurns === 'number' &&
    Number.isFinite(obj.keepRecentTurns) &&
    obj.keepRecentTurns >= 1
  ) {
    out.keepRecentTurns = Math.floor(obj.keepRecentTurns);
  }
  if (typeof obj.enableRemoteCompact === 'boolean') {
    out.enableRemoteCompact = obj.enableRemoteCompact;
  }
  if (typeof obj.compactModel === 'string' && obj.compactModel.trim() !== '') {
    out.compactModel = obj.compactModel.trim();
  }
  if (
    typeof obj.requestTimeoutMs === 'number' &&
    Number.isFinite(obj.requestTimeoutMs) &&
    obj.requestTimeoutMs >= 1
  ) {
    out.requestTimeoutMs = Math.floor(obj.requestTimeoutMs);
  }

  return out;
}

/**
 * Loads persisted runtime settings from JSON file.
 * Returns `{}` when the file does not exist (`ENOENT`).
 */
export async function loadPersistedSettings(settingsPath?: string): Promise<PersistedSettings> {
  const targetPath = settingsPath ?? defaultSettingsPath();
  try {
    const content = await fs.readFile(targetPath, 'utf8');
    const parsed: unknown = JSON.parse(content);
    return sanitizePersistedObject(parsed);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

/**
 * Merges `patch` into existing persisted settings and saves atomically with `0o600` permissions.
 */
export async function savePersistedSettings(
  patch: PersistedSettings,
  opts: SavePersistedSettingsOptions = {},
  settingsPath?: string,
): Promise<PersistedSettings> {
  const targetPath = settingsPath ?? defaultSettingsPath();
  const existing = await loadPersistedSettings(targetPath);

  const merged: PersistedSettings = { ...existing };

  if (patch.upstreamBaseUrl !== undefined) {
    merged.upstreamBaseUrl = patch.upstreamBaseUrl.trim().replace(/\/+$/, '');
  }
  if (patch.upstreamApiKey !== undefined && patch.upstreamApiKey !== '') {
    merged.upstreamApiKey = patch.upstreamApiKey;
  }
  if (patch.upstreamModel !== undefined && patch.upstreamModel.trim() !== '') {
    merged.upstreamModel = patch.upstreamModel.trim();
  }
  if (patch.turnLimit !== undefined) {
    merged.turnLimit = patch.turnLimit;
  }
  if (patch.keepRecentTurns !== undefined) {
    merged.keepRecentTurns = patch.keepRecentTurns;
  }
  if (patch.enableRemoteCompact !== undefined) {
    merged.enableRemoteCompact = patch.enableRemoteCompact;
  }
  if (patch.compactModel !== undefined && patch.compactModel.trim() !== '') {
    merged.compactModel = patch.compactModel.trim();
  }
  if (patch.requestTimeoutMs !== undefined) {
    merged.requestTimeoutMs = patch.requestTimeoutMs;
  }

  if (opts.clearUpstreamApiKey) {
    delete merged.upstreamApiKey;
  }
  if (opts.clearCompactModel) {
    delete merged.compactModel;
  }
  if (opts.clearUpstreamModel) {
    delete merged.upstreamModel;
  }

  const sanitized = sanitizePersistedObject(merged);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });

  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, targetPath);
  await fs.chmod(targetPath, 0o600);

  return sanitized;
}

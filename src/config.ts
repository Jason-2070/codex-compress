import os from 'node:os';
import path from 'node:path';
import type { ProxyConfig } from './types.js';

function parseIntEnv(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid numeric value for ${name}: "${value}"`);
  }
  return parsed;
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

export interface CliConfigOverrides {
  port?: number;
  host?: string;
  upstreamBaseUrl?: string;
  upstreamApiKey?: string;
  upstreamModel?: string;
  turnLimit?: number;
  keepRecentTurns?: number;
  enableRemoteCompact?: boolean;
  compactModel?: string;
  backupDir?: string;
  requestTimeoutMs?: number;
}

/**
 * Loads ProxyConfig from environment variables with optional CLI overrides.
 *
 * Supported env vars:
 * - PORT (default: 8787)
 * - HOST (default: 127.0.0.1)
 * - UPSTREAM_BASE_URL (default: https://api.openai.com/v1)
 * - UPSTREAM_API_KEY (optional; falls back to incoming Authorization header)
 * - TURN_LIMIT (default: 90)
 * - KEEP_RECENT_TURNS (default: 6)
 * - ENABLE_REMOTE_COMPACT (default: false)
 * - COMPACT_MODEL (optional)
 * - BACKUP_DIR (default: ~/.codex-compress/backups)
 * - REQUEST_TIMEOUT_MS (default: 300000)
 */
export function loadConfig(
  overrides: CliConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): ProxyConfig {
  const defaultBackupDir = path.join(os.homedir(), '.codex-compress', 'backups');

  const upstreamBaseUrl = normalizeBaseUrl(
    overrides.upstreamBaseUrl ?? env.UPSTREAM_BASE_URL ?? 'https://api.openai.com/v1',
  );

  const upstreamApiKey = overrides.upstreamApiKey ?? env.UPSTREAM_API_KEY;
  const rawUpstreamModel = overrides.upstreamModel ?? env.UPSTREAM_MODEL;
  const upstreamModel = rawUpstreamModel?.trim() || undefined;
  const compactModel = overrides.compactModel ?? env.COMPACT_MODEL;

  return {
    port: overrides.port ?? parseIntEnv(env.PORT, 8787, 'PORT'),
    host: overrides.host ?? env.HOST ?? '127.0.0.1',
    upstreamBaseUrl,
    ...(upstreamApiKey ? { upstreamApiKey } : {}),
    ...(upstreamModel ? { upstreamModel } : {}),
    turnLimit: overrides.turnLimit ?? parseIntEnv(env.TURN_LIMIT, 90, 'TURN_LIMIT'),
    keepRecentTurns:
      overrides.keepRecentTurns ?? parseIntEnv(env.KEEP_RECENT_TURNS, 6, 'KEEP_RECENT_TURNS'),
    enableRemoteCompact:
      overrides.enableRemoteCompact ?? parseBoolEnv(env.ENABLE_REMOTE_COMPACT, false),
    ...(compactModel ? { compactModel } : {}),
    backupDir: overrides.backupDir ?? env.BACKUP_DIR ?? defaultBackupDir,
    requestTimeoutMs:
      overrides.requestTimeoutMs ??
      parseIntEnv(env.REQUEST_TIMEOUT_MS, 300_000, 'REQUEST_TIMEOUT_MS'),
  };
}

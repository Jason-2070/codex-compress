#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { enableProxyConfig, getBackupStatus, restoreProxyConfig } from './codex-backup.js';
import { loadConfig, type CliConfigOverrides } from './config.js';
import { startServer } from './server.js';
import { defaultSettingsPath, loadPersistedSettings } from './settings-store.js';
import type { ProxyConfig } from './types.js';

function printUsage(): void {
  console.log(`Usage: codex-compress <command> [options]

Commands:
  start     Start the local HTTP/SSE proxy server & Web Control Panel
  enable    Back up ~/.codex/config.toml and enable codex_compress provider
  restore   Restore ~/.codex/config.toml from backup and clean up backup state
  status    Show whether proxy config is currently active

Options:
  -p, --port <number>             Local proxy port (default: 8787)
      --host <host>               Local bind host (default: 127.0.0.1)
      --upstream <url>            Upstream API base URL
  -m, --model <model>             Target upstream model override
      --turn-limit <number>       Proactive rollover turn limit (default: 90)
      --keep-recent-turns <n>     Recent turns preserved verbatim (default: 6)
      --backup-dir <path>         Backup directory path
      --codex-dir <path>          Codex config directory path (default: ~/.codex)
      --open                      Open the Web Control Panel in system browser on start
  -h, --help                      Show this help message`);
}

function parsePositiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid numeric value for ${flag}: "${value}"`);
  }
  return parsed;
}

function hasEnv(env: NodeJS.ProcessEnv, key: string): boolean {
  const val = env[key];
  return val !== undefined && val.trim() !== '';
}

/**
 * Resolves ProxyConfig for `start` by layering:
 *   defaults < persisted settings.json < environment variables < CLI flags
 */
export async function resolveStartConfig(
  overrides: CliConfigOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
  explicitSettingsPath?: string,
): Promise<{ config: ProxyConfig; settingsPath: string }> {
  const baseConfig = loadConfig(overrides, env);
  const settingsPath = explicitSettingsPath ?? defaultSettingsPath(baseConfig.backupDir);
  const persisted = await loadPersistedSettings(settingsPath);

  const layered: CliConfigOverrides = { ...overrides };

  if (
    layered.upstreamBaseUrl === undefined &&
    !hasEnv(env, 'UPSTREAM_BASE_URL') &&
    persisted.upstreamBaseUrl !== undefined
  ) {
    layered.upstreamBaseUrl = persisted.upstreamBaseUrl;
  }

  if (
    layered.upstreamApiKey === undefined &&
    !hasEnv(env, 'UPSTREAM_API_KEY') &&
    persisted.upstreamApiKey !== undefined
  ) {
    layered.upstreamApiKey = persisted.upstreamApiKey;
  }

  if (
    layered.upstreamModel === undefined &&
    !hasEnv(env, 'UPSTREAM_MODEL') &&
    persisted.upstreamModel !== undefined
  ) {
    layered.upstreamModel = persisted.upstreamModel;
  }

  if (
    layered.turnLimit === undefined &&
    !hasEnv(env, 'TURN_LIMIT') &&
    persisted.turnLimit !== undefined
  ) {
    layered.turnLimit = persisted.turnLimit;
  }

  if (
    layered.keepRecentTurns === undefined &&
    !hasEnv(env, 'KEEP_RECENT_TURNS') &&
    persisted.keepRecentTurns !== undefined
  ) {
    layered.keepRecentTurns = persisted.keepRecentTurns;
  }

  if (
    layered.enableRemoteCompact === undefined &&
    !hasEnv(env, 'ENABLE_REMOTE_COMPACT') &&
    persisted.enableRemoteCompact !== undefined
  ) {
    layered.enableRemoteCompact = persisted.enableRemoteCompact;
  }

  if (
    layered.compactModel === undefined &&
    !hasEnv(env, 'COMPACT_MODEL') &&
    persisted.compactModel !== undefined
  ) {
    layered.compactModel = persisted.compactModel;
  }

  if (
    layered.requestTimeoutMs === undefined &&
    !hasEnv(env, 'REQUEST_TIMEOUT_MS') &&
    persisted.requestTimeoutMs !== undefined
  ) {
    layered.requestTimeoutMs = persisted.requestTimeoutMs;
  }

  return {
    config: loadConfig(layered, env),
    settingsPath,
  };
}

export function openInBrowser(url: string): void {
  const platform = process.platform;
  let cmd: string;
  let args: string[];

  if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {
      // Ignore browser launch errors on headless environments
    });
    child.unref();
  } catch {
    // Ignore synchronous spawn errors
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      upstream: { type: 'string' },
      model: { type: 'string', short: 'm' },
      'turn-limit': { type: 'string' },
      'keep-recent-turns': { type: 'string' },
      'backup-dir': { type: 'string' },
      'codex-dir': { type: 'string' },
      open: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    printUsage();
    return;
  }

  const command = positionals[0];
  if (!command) {
    printUsage();
    process.exitCode = 1;
    return;
  }

  const overrides: CliConfigOverrides = {};
  const port = parsePositiveInt(values.port, '--port');
  if (port !== undefined) overrides.port = port;
  if (values.host !== undefined) overrides.host = values.host;
  if (values.upstream !== undefined) overrides.upstreamBaseUrl = values.upstream;
  if (values.model !== undefined && values.model.trim() !== '') {
    overrides.upstreamModel = values.model.trim();
  }
  const turnLimit = parsePositiveInt(values['turn-limit'], '--turn-limit');
  if (turnLimit !== undefined) overrides.turnLimit = turnLimit;
  const keepRecentTurns = parsePositiveInt(values['keep-recent-turns'], '--keep-recent-turns');
  if (keepRecentTurns !== undefined) overrides.keepRecentTurns = keepRecentTurns;
  if (values['backup-dir'] !== undefined) overrides.backupDir = values['backup-dir'];

  const codexDir = values['codex-dir'];

  switch (command) {
    case 'start': {
      const { config, settingsPath } = await resolveStartConfig(overrides);
      const running = await startServer(config, {
        ...(codexDir ? { codexDir } : {}),
        settingsPath,
      });
      const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
      const dashboardUrl = `http://${displayHost}:${running.port}/`;
      const proxyApiUrl = `http://${displayHost}:${running.port}/v1`;

      console.log(`codex-compress running:`);
      console.log(`  Proxy API URL:         ${proxyApiUrl}`);
      console.log(`  Web Control Panel URL: ${dashboardUrl}`);
      console.log(`  Upstream Relay:        ${config.upstreamBaseUrl}`);
      console.log(`  Target Model:          ${config.upstreamModel ?? '(passthrough client model)'}`);
      console.log(`  Turn Limit / Keep:     ${config.turnLimit} turns (keep recent ${config.keepRecentTurns})`);

      if (values.open) {
        openInBrowser(dashboardUrl);
      }
      break;
    }
    case 'enable': {
      const config = loadConfig(overrides);
      const result = await enableProxyConfig({
        codexDir,
        backupDir: config.backupDir,
        port: config.port,
        host: config.host,
        ...(config.upstreamModel ? { model: config.upstreamModel } : {}),
      });
      if (result.alreadyEnabled) {
        console.log(
          `Proxy config already active (backup preserved). Updated ${result.configPath} -> ${result.manifest.proxyBaseUrl}`,
        );
      } else {
        console.log(
          `Proxy config enabled at ${result.configPath} (backup saved to ${result.manifestPath})`,
        );
      }
      break;
    }
    case 'restore': {
      const config = loadConfig(overrides);
      const result = await restoreProxyConfig({
        codexDir,
        backupDir: config.backupDir,
      });
      if (!result.restored) {
        console.log(`No active backup found for ${result.configPath}. Nothing to restore.`);
      } else if (result.existedBefore) {
        console.log(`Restored original ${result.configPath} and cleaned up backup state.`);
      } else {
        console.log(`Removed created ${result.configPath} and cleaned up backup state.`);
      }
      break;
    }
    case 'status': {
      const config = loadConfig(overrides);
      const status = await getBackupStatus({
        codexDir,
        backupDir: config.backupDir,
      });
      console.log(`active: ${status.active}`);
      console.log(`configPath: ${status.configPath}`);
      if (status.active) {
        console.log(`createdAt: ${status.createdAt}`);
        console.log(`providerId: ${status.providerId}`);
        console.log(`proxyBaseUrl: ${status.proxyBaseUrl}`);
        console.log(`configuredModel: ${status.configuredModel ?? '(default)'}`);
        console.log(`alignedThreadsCount: ${status.alignedThreadsCount}`);
      }
      break;
    }
    default: {
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exitCode = 1;
    }
  }
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(argv1);
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exitCode = 1;
  });
}

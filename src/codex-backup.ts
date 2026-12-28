import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupFileEntry, BackupManifest } from './types.js';

export interface StoredBackupFileEntry extends BackupFileEntry {
  mode: number | null;
}

export interface StoredBackupManifest extends BackupManifest {
  configuredModel?: string | null;
  alignedThreadsCount?: number;
  entries: StoredBackupFileEntry[];
}

export interface CodexBackupOptions {
  /** Path to .codex directory (default: ~/.codex) */
  codexDir?: string;
  /** Path to backup directory (default: ~/.codex-compress/backups) */
  backupDir?: string;
  /** Local proxy port (default: 8787) */
  port?: number;
  /** Local proxy host (default: 127.0.0.1) */
  host?: string;
  /** Provider ID in config.toml (default: codex_compress) */
  providerId?: string;
  /**
   * Optional explicit env_key for [model_providers.<id>].
   * When omitted (default), `experimental_bearer_token` is written instead so
   * Codex Desktop (launchd) works without shell environment variables.
   */
  envKey?: string;
  /** Optional top-level model override in config.toml */
  model?: string;
}

export interface EnableProxyResult {
  alreadyEnabled: boolean;
  configPath: string;
  manifestPath: string;
  manifest: StoredBackupManifest;
}

export interface RestoreProxyResult {
  restored: boolean;
  configPath: string;
  existedBefore: boolean;
}

export interface BackupStatus {
  active: boolean;
  createdAt: string | null;
  configPath: string;
  providerId: string | null;
  proxyBaseUrl: string | null;
  configuredModel: string | null;
  alignedThreadsCount: number;
  backupDir: string;
  manifest: StoredBackupManifest | null;
}

interface ThreadsProviderMap {
  defaultProvider: string;
  threads: Record<string, string>;
}

const DEFAULT_PROVIDER_ID = 'codex_compress';
const DEFAULT_LOCAL_BEARER_TOKEN = 'codex-compress-local';

function resolvePaths(opts: CodexBackupOptions) {
  const codexDir = opts.codexDir ?? path.join(os.homedir(), '.codex');
  const backupDir = opts.backupDir ?? path.join(os.homedir(), '.codex-compress', 'backups');
  const configPath = path.join(codexDir, 'config.toml');
  const sqlitePath = path.join(codexDir, 'state_5.sqlite');
  const manifestPath = path.join(backupDir, 'manifest.json');
  const threadsMapPath = path.join(backupDir, 'threads-provider-map.json');
  const backupFilesDir = path.join(backupDir, 'files');
  const port = opts.port ?? 8787;
  const host = opts.host ?? '127.0.0.1';
  const providerId = opts.providerId ?? DEFAULT_PROVIDER_ID;
  const explicitEnvKey =
    opts.envKey !== undefined && opts.envKey.trim().length > 0 ? opts.envKey.trim() : undefined;
  const proxyBaseUrl = `http://${host}:${port}/v1`;
  const normalizedModel =
    opts.model !== undefined && opts.model.trim().length > 0 ? opts.model.trim() : undefined;

  return {
    codexDir,
    backupDir,
    configPath,
    sqlitePath,
    manifestPath,
    threadsMapPath,
    backupFilesDir,
    providerId,
    explicitEnvKey,
    proxyBaseUrl,
    normalizedModel,
  };
}

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readManifestIfExists(manifestPath: string): Promise<StoredBackupManifest | null> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(raw) as StoredBackupManifest;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function writeManifestAtomic(
  backupDir: string,
  manifestPath: string,
  manifest: StoredBackupManifest,
): Promise<void> {
  await fs.mkdir(backupDir, { recursive: true });
  const tmpManifestPath = path.join(
    backupDir,
    `manifest.json.tmp.${process.pid}.${Date.now()}`,
  );
  await fs.writeFile(tmpManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.rename(tmpManifestPath, manifestPath);
}

async function readThreadsMapIfExists(threadsMapPath: string): Promise<ThreadsProviderMap | null> {
  try {
    const raw = await fs.readFile(threadsMapPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ThreadsProviderMap>;
    return {
      defaultProvider:
        typeof parsed.defaultProvider === 'string' && parsed.defaultProvider.trim() !== ''
          ? parsed.defaultProvider.trim()
          : 'openai',
      threads:
        parsed.threads && typeof parsed.threads === 'object' && !Array.isArray(parsed.threads)
          ? (parsed.threads as Record<string, string>)
          : {},
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function writeThreadsMapAtomic(
  backupDir: string,
  threadsMapPath: string,
  map: ThreadsProviderMap,
): Promise<void> {
  await fs.mkdir(backupDir, { recursive: true });
  const tmpPath = `${threadsMapPath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(map, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.chmod(tmpPath, 0o600);
  await fs.rename(tmpPath, threadsMapPath);
  await fs.chmod(threadsMapPath, 0o600);
}

function hasThreadsModelProviderColumn(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(threads)').all() as Array<Record<string, unknown>>;
  if (cols.length === 0) return false;
  const names = new Set(cols.map((col) => String(col.name ?? '')));
  return names.has('id') && names.has('model_provider');
}

/**
 * Aligns existing `threads.model_provider` in `~/.codex/state_5.sqlite` to `providerId`
 * so resumed Codex Desktop threads route through `codex_compress` instead of staying
 * pinned to `'openai'`. Persists original per-thread provider mapping for reversible restore.
 */
async function alignSqliteThreadsProvider(
  sqlitePath: string,
  backupDir: string,
  threadsMapPath: string,
  providerId: string,
): Promise<number> {
  const existingMap = await readThreadsMapIfExists(threadsMapPath);
  const map: ThreadsProviderMap = existingMap ?? {
    defaultProvider: 'openai',
    threads: {},
  };

  if (!(await fileExists(sqlitePath))) {
    return Object.keys(map.threads).length;
  }

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('PRAGMA busy_timeout = 3000;');
    if (!hasThreadsModelProviderColumn(db)) {
      return Object.keys(map.threads).length;
    }

    const rows = db
      .prepare("SELECT id, model_provider FROM threads WHERE COALESCE(model_provider, '') <> ?")
      .all(providerId) as Array<Record<string, unknown>>;

    for (const row of rows) {
      if (row.id === null || row.id === undefined) continue;
      const id = String(row.id);
      if (!id) continue;
      const origProvider =
        typeof row.model_provider === 'string' && row.model_provider.trim() !== ''
          ? row.model_provider.trim()
          : 'openai';
      if (!(id in map.threads)) {
        map.threads[id] = origProvider;
      }
    }

    // Choose defaultProvider from the most common original provider (fallback 'openai')
    const counts = new Map<string, number>();
    for (const prov of Object.values(map.threads)) {
      if (prov && prov !== providerId) {
        counts.set(prov, (counts.get(prov) ?? 0) + 1);
      }
    }
    let bestProvider = map.defaultProvider || 'openai';
    let bestCount = 0;
    for (const [prov, count] of counts.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestProvider = prov;
      }
    }
    map.defaultProvider = bestProvider;

    await writeThreadsMapAtomic(backupDir, threadsMapPath, map);

    db.prepare(
      "UPDATE threads SET model_provider = ? WHERE COALESCE(model_provider, '') <> ?",
    ).run(providerId, providerId);

    return Object.keys(map.threads).length;
  } finally {
    db.close();
  }
}

/**
 * Reversibly restores `threads.model_provider` in `state_5.sqlite` for all previously
 * aligned threads, and re-assigns any new threads created while using `providerId`
 * back to `defaultProvider` (`'openai'`) so they remain visible in Codex Desktop.
 */
async function restoreSqliteThreadsProvider(
  sqlitePath: string,
  threadsMapPath: string,
  providerId: string,
): Promise<void> {
  const map = await readThreadsMapIfExists(threadsMapPath);

  if (await fileExists(sqlitePath)) {
    const db = new DatabaseSync(sqlitePath);
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      if (hasThreadsModelProviderColumn(db)) {
        const fallbackProvider = map?.defaultProvider || 'openai';
        db.exec('BEGIN IMMEDIATE;');
        try {
          if (map) {
            const updateById = db.prepare('UPDATE threads SET model_provider = ? WHERE id = ?');
            for (const [id, origProvider] of Object.entries(map.threads)) {
              updateById.run(origProvider || fallbackProvider, id);
            }
          }
          db.prepare('UPDATE threads SET model_provider = ? WHERE model_provider = ?').run(
            fallbackProvider,
            providerId,
          );
          db.exec('COMMIT;');
        } catch (err) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      }
    } finally {
      db.close();
    }
  }

  await fs.rm(threadsMapPath, { force: true });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTomlString(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function extractTopLevelBearerToken(tomlContent: string): string | undefined {
  if (!tomlContent) return undefined;
  const lines = tomlContent.split(/\r?\n/);
  const sectionHeaderRegex = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

  for (const line of lines) {
    if (sectionHeaderRegex.test(line)) break;
    const match = line.match(
      /^\s*experimental_bearer_token\s*=\s*(?:"([^"]+)"|'([^']+)')/,
    );
    const token = match?.[1] ?? match?.[2];
    if (token && token.trim() !== '') {
      return token.trim();
    }
  }
  return undefined;
}

function upsertTopLevelKey(
  lines: string[],
  sectionHeaderRegex: RegExp,
  keyRegex: RegExp,
  assignment: string,
): void {
  const rawFirstSectionIdx = lines.findIndex((line) => sectionHeaderRegex.test(line));
  const hasSections = rawFirstSectionIdx !== -1;
  const firstSectionIdx = hasSections ? rawFirstSectionIdx : lines.length;

  for (let i = 0; i < firstSectionIdx; i++) {
    const line = lines[i];
    if (line !== undefined && keyRegex.test(line)) {
      lines[i] = assignment;
      return;
    }
  }

  if (firstSectionIdx === 0) {
    if (hasSections) {
      lines.unshift(assignment, '');
    } else {
      lines.push(assignment);
    }
  } else {
    let insertIdx = firstSectionIdx;
    while (insertIdx > 0 && lines[insertIdx - 1]?.trim() === '') {
      insertIdx--;
    }
    lines.splice(insertIdx, 0, assignment);
  }
}

/**
 * Updates or creates config.toml content with optional top-level `model`,
 * `model_provider`, and `[model_providers.<providerId>]` while preserving unrelated user settings.
 *
 * When `params.envKey` is explicitly provided, writes `env_key` in `[model_providers.<providerId>]`.
 * Otherwise (default), writes `experimental_bearer_token` (inheriting top-level
 * `experimental_bearer_token` if present, else `"codex-compress-local"`) and strips any old `env_key`.
 */
export function updateCodexConfigToml(
  existingContent: string,
  params: {
    providerId: string;
    proxyBaseUrl: string;
    envKey?: string;
    model?: string;
  },
): string {
  const { providerId, proxyBaseUrl, envKey, model } = params;
  const topLevelBearer = extractTopLevelBearerToken(existingContent);
  const explicitEnvKey =
    envKey !== undefined && envKey.trim().length > 0 ? envKey.trim() : undefined;

  const authEntry: [string, string] = explicitEnvKey
    ? ['env_key', `env_key = ${formatTomlString(explicitEnvKey)}`]
    : [
        'experimental_bearer_token',
        `experimental_bearer_token = ${formatTomlString(topLevelBearer ?? DEFAULT_LOCAL_BEARER_TOKEN)}`,
      ];
  const obsoleteAuthKey = explicitEnvKey ? 'experimental_bearer_token' : 'env_key';
  const obsoleteAuthRegex = new RegExp(`^\\s*${escapeRegExp(obsoleteAuthKey)}\\s*=`);

  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];

  const sectionHeaderRegex = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  const topLevelModelRegex = /^\s*model\s*=/;
  const topLevelProviderRegex = /^\s*model_provider\s*=/;
  const targetHeader = `[model_providers.${providerId}]`;
  const targetHeaderRegex = new RegExp(
    `^\\s*\\[${escapeRegExp(`model_providers.${providerId}`)}\\]\\s*(?:#.*)?$`,
  );

  // 1a. Optional top-level `model = "<model>"` before first [section]
  if (model !== undefined && model.trim().length > 0) {
    upsertTopLevelKey(
      lines,
      sectionHeaderRegex,
      topLevelModelRegex,
      `model = ${formatTomlString(model.trim())}`,
    );
  }

  // 1b. Update or insert top-level `model_provider = "<providerId>"` before first [section]
  upsertTopLevelKey(
    lines,
    sectionHeaderRegex,
    topLevelProviderRegex,
    `model_provider = ${formatTomlString(providerId)}`,
  );

  // 2. Find [model_providers.<providerId>] section if it already exists
  const targetStartIdx = lines.findIndex((line) => targetHeaderRegex.test(line));

  if (targetStartIdx !== -1) {
    let targetEndIdx = lines.length;
    for (let i = targetStartIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line !== undefined && sectionHeaderRegex.test(line)) {
        targetEndIdx = i;
        break;
      }
    }

    // Strip obsolete auth key inside [model_providers.<providerId>]
    for (let i = targetEndIdx - 1; i > targetStartIdx; i--) {
      const line = lines[i];
      if (line !== undefined && obsoleteAuthRegex.test(line)) {
        lines.splice(i, 1);
        targetEndIdx--;
      }
    }

    const desiredEntries: Array<[string, string]> = [
      ['name', `name = "codex-compress"`],
      ['base_url', `base_url = ${formatTomlString(proxyBaseUrl)}`],
      ['wire_api', `wire_api = "responses"`],
      ['supports_websockets', `supports_websockets = false`],
      authEntry,
    ];

    const seenKeys = new Set<string>();
    for (let i = targetStartIdx + 1; i < targetEndIdx; i++) {
      const line = lines[i];
      if (line === undefined) continue;
      for (const [key, replacement] of desiredEntries) {
        const keyRegex = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
        if (keyRegex.test(line)) {
          lines[i] = replacement;
          seenKeys.add(key);
          break;
        }
      }
    }

    const missingLines = desiredEntries
      .filter(([key]) => !seenKeys.has(key))
      .map(([, line]) => line);

    if (missingLines.length > 0) {
      let insertIdx = targetEndIdx;
      while (insertIdx > targetStartIdx + 1 && lines[insertIdx - 1]?.trim() === '') {
        insertIdx--;
      }
      lines.splice(insertIdx, 0, ...missingLines);
    }
  } else {
    // Append new [model_providers.<providerId>] section at the end
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') {
      lines.pop();
    }
    if (lines.length > 0) {
      lines.push('');
    }
    lines.push(
      targetHeader,
      `name = "codex-compress"`,
      `base_url = ${formatTomlString(proxyBaseUrl)}`,
      `wire_api = "responses"`,
      `supports_websockets = false`,
      authEntry[1],
    );
  }

  const joined = lines.join(eol);
  return joined.endsWith(eol) ? joined : `${joined}${eol}`;
}

/**
 * Backs up existing ~/.codex/config.toml (if present), aligns ~/.codex/state_5.sqlite
 * thread providers reversibly, and writes proxy provider configuration.
 */
export async function enableProxyConfig(
  opts: CodexBackupOptions = {},
): Promise<EnableProxyResult> {
  const {
    codexDir,
    backupDir,
    configPath,
    sqlitePath,
    manifestPath,
    threadsMapPath,
    backupFilesDir,
    providerId,
    explicitEnvKey,
    proxyBaseUrl,
    normalizedModel,
  } = resolvePaths(opts);

  const existingManifest = await readManifestIfExists(manifestPath);
  await fs.mkdir(codexDir, { recursive: true });

  if (existingManifest) {
    const primaryEntry = existingManifest.entries[0];
    const baseContent =
      primaryEntry?.existed && primaryEntry.backupPath && (await fileExists(primaryEntry.backupPath))
        ? await fs.readFile(primaryEntry.backupPath, 'utf8')
        : '';

    const updatedConfig = updateCodexConfigToml(baseContent, {
      providerId,
      proxyBaseUrl,
      ...(explicitEnvKey ? { envKey: explicitEnvKey } : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
    });

    const alignedThreadsCount = await alignSqliteThreadsProvider(
      sqlitePath,
      backupDir,
      threadsMapPath,
      providerId,
    );

    existingManifest.proxyBaseUrl = proxyBaseUrl;
    existingManifest.configuredModel = normalizedModel ?? null;
    existingManifest.alignedThreadsCount = alignedThreadsCount;
    await writeManifestAtomic(backupDir, manifestPath, existingManifest);
    await fs.writeFile(configPath, updatedConfig, 'utf8');

    return {
      alreadyEnabled: true,
      configPath,
      manifestPath,
      manifest: existingManifest,
    };
  }

  const currentConfigContent = (await fileExists(configPath))
    ? await fs.readFile(configPath, 'utf8')
    : '';
  const updatedConfig = updateCodexConfigToml(currentConfigContent, {
    providerId,
    proxyBaseUrl,
    ...(explicitEnvKey ? { envKey: explicitEnvKey } : {}),
    ...(normalizedModel ? { model: normalizedModel } : {}),
  });

  await fs.mkdir(backupFilesDir, { recursive: true });

  let entry: StoredBackupFileEntry;
  if (await fileExists(configPath)) {
    const stat = await fs.stat(configPath);
    const originalBytes = await fs.readFile(configPath);
    const sha256 = sha256Hex(originalBytes);
    const mode = stat.mode & 0o777;
    const backupFilePath = path.join(backupFilesDir, 'config.toml');

    await fs.writeFile(backupFilePath, originalBytes);
    await fs.chmod(backupFilePath, mode);

    entry = {
      originalPath: configPath,
      backupPath: backupFilePath,
      existed: true,
      sha256,
      mode,
    };
  } else {
    entry = {
      originalPath: configPath,
      backupPath: null,
      existed: false,
      sha256: null,
      mode: null,
    };
  }

  const alignedThreadsCount = await alignSqliteThreadsProvider(
    sqlitePath,
    backupDir,
    threadsMapPath,
    providerId,
  );

  const manifest: StoredBackupManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    providerId,
    proxyBaseUrl,
    configuredModel: normalizedModel ?? null,
    alignedThreadsCount,
    entries: [entry],
  };

  await writeManifestAtomic(backupDir, manifestPath, manifest);
  await fs.writeFile(configPath, updatedConfig, 'utf8');

  return {
    alreadyEnabled: false,
    configPath,
    manifestPath,
    manifest,
  };
}

/**
 * Restores ~/.codex/config.toml to its exact pre-proxy state (or deletes it if it did not exist),
 * restores ~/.codex/state_5.sqlite thread providers, verifies SHA-256 against the manifest,
 * and removes active backup state.
 */
export async function restoreProxyConfig(
  opts: CodexBackupOptions = {},
): Promise<RestoreProxyResult> {
  const { configPath, sqlitePath, manifestPath, threadsMapPath, backupFilesDir, providerId } =
    resolvePaths(opts);

  const manifest = await readManifestIfExists(manifestPath);
  if (!manifest) {
    return {
      restored: false,
      configPath,
      existedBefore: await fileExists(configPath),
    };
  }

  let existedBefore = false;
  let targetConfigPath = configPath;

  for (const entry of manifest.entries) {
    targetConfigPath = entry.originalPath;
    if (entry.existed) {
      existedBefore = true;
      if (!entry.backupPath || !entry.sha256) {
        throw new Error(`Invalid backup manifest entry for ${entry.originalPath}`);
      }

      const backupBytes = await fs.readFile(entry.backupPath);
      const backupHash = sha256Hex(backupBytes);
      if (backupHash !== entry.sha256) {
        throw new Error(
          `Backup integrity check failed for ${entry.backupPath}: expected ${entry.sha256}, got ${backupHash}`,
        );
      }

      await fs.mkdir(path.dirname(entry.originalPath), { recursive: true });
      await fs.writeFile(entry.originalPath, backupBytes);
      if (entry.mode !== null && entry.mode !== undefined) {
        await fs.chmod(entry.originalPath, entry.mode);
      }

      const restoredBytes = await fs.readFile(entry.originalPath);
      const restoredHash = sha256Hex(restoredBytes);
      if (restoredHash !== entry.sha256) {
        throw new Error(
          `Restored file SHA-256 mismatch for ${entry.originalPath}: expected ${entry.sha256}, got ${restoredHash}`,
        );
      }
    } else {
      await fs.rm(entry.originalPath, { force: true });
    }
  }

  await restoreSqliteThreadsProvider(
    sqlitePath,
    threadsMapPath,
    manifest.providerId || providerId,
  );

  await fs.rm(backupFilesDir, { recursive: true, force: true });
  await fs.rm(manifestPath, { force: true });

  return {
    restored: true,
    configPath: targetConfigPath,
    existedBefore,
  };
}

/**
 * Reports whether proxy config is currently active, backup timestamp, aligned threads count,
 * and target config.toml path.
 */
export async function getBackupStatus(opts: CodexBackupOptions = {}): Promise<BackupStatus> {
  const { backupDir, configPath, manifestPath } = resolvePaths(opts);
  const manifest = await readManifestIfExists(manifestPath);

  if (!manifest) {
    return {
      active: false,
      createdAt: null,
      configPath,
      providerId: null,
      proxyBaseUrl: null,
      configuredModel: null,
      alignedThreadsCount: 0,
      backupDir,
      manifest: null,
    };
  }

  return {
    active: true,
    createdAt: manifest.createdAt,
    configPath: manifest.entries[0]?.originalPath ?? configPath,
    providerId: manifest.providerId,
    proxyBaseUrl: manifest.proxyBaseUrl,
    configuredModel: manifest.configuredModel ?? null,
    alignedThreadsCount: manifest.alignedThreadsCount ?? 0,
    backupDir,
    manifest,
  };
}

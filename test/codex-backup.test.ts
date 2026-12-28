import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  enableProxyConfig,
  getBackupStatus,
  restoreProxyConfig,
} from '../src/codex-backup.ts';

const tempDirs: string[] = [];

async function makeTempWorkspace(): Promise<{ codexDir: string; backupDir: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-backup-test-'));
  tempDirs.push(root);
  const codexDir = path.join(root, '.codex');
  const backupDir = path.join(root, 'backups');
  await fs.mkdir(codexDir, { recursive: true });
  return { codexDir, backupDir };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('codex-backup', () => {
  it('backs up existing config.toml, preserves custom settings, and restores exact bytes and mode', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const configPath = path.join(codexDir, 'config.toml');

    const originalContent = [
      '# User Codex configuration',
      'model = "gpt-5.3-codex"',
      'model_provider = "openai"',
      'approval_policy = "on-request"',
      '',
      '[model_providers.openai]',
      'name = "OpenAI"',
      'base_url = "https://api.openai.com/v1"',
      '',
      '[features]',
      'shell_tool = true',
      '',
    ].join('\n');

    await fs.writeFile(configPath, originalContent, 'utf8');
    await fs.chmod(configPath, 0o600);

    const statusBefore = await getBackupStatus({ codexDir, backupDir });
    assert.equal(statusBefore.active, false);
    assert.equal(statusBefore.createdAt, null);
    assert.equal(statusBefore.configPath, configPath);

    const enabled = await enableProxyConfig({ codexDir, backupDir, port: 9123 });
    assert.equal(enabled.alreadyEnabled, false);
    assert.equal(enabled.configPath, configPath);
    assert.equal(enabled.manifest.entries[0]?.existed, true);
    assert.equal(enabled.manifest.entries[0]?.mode, 0o600);

    const updatedContent = await fs.readFile(configPath, 'utf8');
    assert.match(updatedContent, /^model_provider = "codex_compress"$/m);
    assert.match(updatedContent, /^model = "gpt-5\.3-codex"$/m);
    assert.match(updatedContent, /^approval_policy = "on-request"$/m);
    assert.match(updatedContent, /^\[model_providers\.openai\]$/m);
    assert.match(updatedContent, /^\[features\]$/m);
    assert.match(updatedContent, /^shell_tool = true$/m);
    assert.match(updatedContent, /^\[model_providers\.codex_compress\]$/m);
    assert.match(updatedContent, /^name = "codex-compress"$/m);
    assert.match(updatedContent, /^base_url = "http:\/\/127\.0\.0\.1:9123\/v1"$/m);
    assert.match(updatedContent, /^wire_api = "responses"$/m);
    assert.match(updatedContent, /^supports_websockets = false$/m);
    assert.match(updatedContent, /^experimental_bearer_token = "codex-compress-local"$/m);
    assert.doesNotMatch(updatedContent, /^env_key = /m);

    const statusActive = await getBackupStatus({ codexDir, backupDir });
    assert.equal(statusActive.active, true);
    assert.ok(statusActive.createdAt);
    assert.equal(statusActive.configPath, configPath);

    const restored = await restoreProxyConfig({ codexDir, backupDir });
    assert.equal(restored.restored, true);
    assert.equal(restored.existedBefore, true);

    const restoredBytes = await fs.readFile(configPath);
    assert.deepEqual(restoredBytes, Buffer.from(originalContent, 'utf8'));

    const restoredStat = await fs.stat(configPath);
    assert.equal(restoredStat.mode & 0o777, 0o600);

    const statusAfter = await getBackupStatus({ codexDir, backupDir });
    assert.equal(statusAfter.active, false);

    // Backup files and manifest must be cleaned up
    await assert.rejects(fs.access(path.join(backupDir, 'manifest.json')));
    await assert.rejects(fs.access(path.join(backupDir, 'files')));
  });

  it('creates config.toml when absent and deletes it cleanly on restore', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const configPath = path.join(codexDir, 'config.toml');

    const enabled = await enableProxyConfig({ codexDir, backupDir, port: 8787 });
    assert.equal(enabled.alreadyEnabled, false);
    assert.equal(enabled.manifest.entries[0]?.existed, false);
    assert.equal(enabled.manifest.entries[0]?.backupPath, null);
    assert.equal(enabled.manifest.entries[0]?.sha256, null);

    const createdContent = await fs.readFile(configPath, 'utf8');
    assert.match(createdContent, /^model_provider = "codex_compress"$/m);
    assert.match(createdContent, /^base_url = "http:\/\/127\.0\.0\.1:8787\/v1"$/m);
    assert.match(createdContent, /^supports_websockets = false$/m);

    const restored = await restoreProxyConfig({ codexDir, backupDir });
    assert.equal(restored.restored, true);
    assert.equal(restored.existedBefore, false);

    await assert.rejects(fs.access(configPath));
    const statusAfter = await getBackupStatus({ codexDir, backupDir });
    assert.equal(statusAfter.active, false);
  });

  it('is idempotent when enableProxyConfig is called twice and preserves original backup', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const configPath = path.join(codexDir, 'config.toml');
    const originalContent = 'model = "o3"\nmodel_provider = "openai"\n';
    await fs.writeFile(configPath, originalContent, 'utf8');

    const first = await enableProxyConfig({ codexDir, backupDir, port: 8787 });
    assert.equal(first.alreadyEnabled, false);

    // Second call with a different port should NOT overwrite the original backup
    const second = await enableProxyConfig({ codexDir, backupDir, port: 9999 });
    assert.equal(second.alreadyEnabled, true);
    assert.equal(second.manifest.createdAt, first.manifest.createdAt);
    assert.equal(second.manifest.entries[0]?.sha256, first.manifest.entries[0]?.sha256);

    const updatedContent = await fs.readFile(configPath, 'utf8');
    assert.match(updatedContent, /^base_url = "http:\/\/127\.0\.0\.1:9999\/v1"$/m);

    const restored = await restoreProxyConfig({ codexDir, backupDir });
    assert.equal(restored.restored, true);
    assert.equal(await fs.readFile(configPath, 'utf8'), originalContent);
  });

  it('uses top-level experimental_bearer_token and strips legacy env_key by default, or writes env_key when explicitly passed', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const configPath = path.join(codexDir, 'config.toml');
    const originalContent = [
      'model_provider = "codex_compress"',
      'experimental_bearer_token = "top-level-relay-token"',
      '',
      '[model_providers.codex_compress]',
      'name = "custom"',
      'env_key = "LEGACY_ENV_KEY"',
      '',
    ].join('\n');
    await fs.writeFile(configPath, originalContent, 'utf8');

    // Default call inherits top-level experimental_bearer_token and strips legacy env_key
    await enableProxyConfig({ codexDir, backupDir, port: 8787 });
    const defaultUpdated = await fs.readFile(configPath, 'utf8');
    assert.match(
      defaultUpdated,
      /\[model_providers\.codex_compress\][\s\S]*experimental_bearer_token = "top-level-relay-token"/,
    );
    assert.doesNotMatch(defaultUpdated, /^env_key = /m);
    assert.match(defaultUpdated, /^supports_websockets = false$/m);

    // Explicit envKey switches provider section to env_key and strips provider experimental_bearer_token
    await enableProxyConfig({ codexDir, backupDir, port: 8787, envKey: 'CUSTOM_RELAY_KEY' });
    const explicitUpdated = await fs.readFile(configPath, 'utf8');
    assert.match(explicitUpdated, /^env_key = "CUSTOM_RELAY_KEY"$/m);
    // Top-level experimental_bearer_token remains intact, provider-level one is stripped
    const providerBlock = explicitUpdated.split('[model_providers.codex_compress]')[1] ?? '';
    assert.doesNotMatch(providerBlock, /experimental_bearer_token/);

    await restoreProxyConfig({ codexDir, backupDir });
    assert.equal(await fs.readFile(configPath, 'utf8'), originalContent);
  });

  it('reversibly aligns state_5.sqlite threads.model_provider and keeps mid-takeover threads visible on restore', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const sqlitePath = path.join(codexDir, 'state_5.sqlite');

    // Seed real SQLite state_5.sqlite matching Codex Desktop threads schema
    {
      const db = new DatabaseSync(sqlitePath);
      try {
        db.exec(`
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            title TEXT,
            model_provider TEXT
          );
        `);
        const insert = db.prepare(
          'INSERT INTO threads (id, title, model_provider) VALUES (?, ?, ?)',
        );
        insert.run('thread-1', 'First OpenAI thread', 'openai');
        insert.run('thread-2', 'Second OpenAI thread', 'openai');
        insert.run('thread-3', 'Custom Azure thread', 'azure');
        insert.run('thread-4', 'Null provider thread', null);
      } finally {
        db.close();
      }
    }

    const enabled = await enableProxyConfig({ codexDir, backupDir, port: 8787 });
    assert.equal(enabled.manifest.alignedThreadsCount, 4);

    const status = await getBackupStatus({ codexDir, backupDir });
    assert.equal(status.alignedThreadsCount, 4);

    const mapPath = path.join(backupDir, 'threads-provider-map.json');
    const mapStat = await fs.stat(mapPath);
    assert.equal(mapStat.mode & 0o777, 0o600);

    // Verify all existing threads are aligned to codex_compress, then simulate a new thread created mid-takeover
    {
      const db = new DatabaseSync(sqlitePath);
      try {
        const rows = db
          .prepare('SELECT id, model_provider FROM threads ORDER BY id')
          .all() as Array<{ id: string; model_provider: string }>;
        assert.equal(rows.length, 4);
        for (const r of rows) {
          assert.equal(r.model_provider, 'codex_compress');
        }

        db.prepare('INSERT INTO threads (id, title, model_provider) VALUES (?, ?, ?)').run(
          'thread-new',
          'Created while using codex_compress',
          'codex_compress',
        );
      } finally {
        db.close();
      }
    }

    // Idempotent second enableProxyConfig must not clobber original thread provider map
    await enableProxyConfig({ codexDir, backupDir, port: 8788 });
    assert.equal((await getBackupStatus({ codexDir, backupDir })).alignedThreadsCount, 4);

    // Restore: existing threads revert to original providers, and mid-takeover thread reverts to defaultProvider ('openai')
    await restoreProxyConfig({ codexDir, backupDir });
    await assert.rejects(fs.access(mapPath));

    {
      const db = new DatabaseSync(sqlitePath);
      try {
        const rows = db
          .prepare('SELECT id, model_provider FROM threads ORDER BY id')
          .all() as Array<{ id: string; model_provider: string }>;
        const byId = Object.fromEntries(rows.map((r) => [r.id, r.model_provider]));
        assert.deepEqual(byId, {
          'thread-1': 'openai',
          'thread-2': 'openai',
          'thread-3': 'azure',
          'thread-4': 'openai',
          'thread-new': 'openai',
        });
      } finally {
        db.close();
      }
    }
  });

  it('injects, updates, and clears top-level model while preserving zero-trace restore', async () => {
    const { codexDir, backupDir } = await makeTempWorkspace();
    const configPath = path.join(codexDir, 'config.toml');
    const originalContent = [
      '# Custom comment',
      'model = "o3"',
      'model_provider = "openai"',
      '',
      '[features]',
      'shell_tool = true',
      '',
    ].join('\n');
    await fs.writeFile(configPath, originalContent, 'utf8');

    // 1. Enable with explicit model override
    await enableProxyConfig({ codexDir, backupDir, port: 8787, model: 'gpt-5.3-codex' });
    let activeToml = await fs.readFile(configPath, 'utf8');
    assert.match(activeToml, /^model = "gpt-5\.3-codex"$/m);
    assert.match(activeToml, /^model_provider = "codex_compress"$/m);
    assert.equal((await getBackupStatus({ codexDir, backupDir })).configuredModel, 'gpt-5.3-codex');

    // 2. Change model while takeover is active
    await enableProxyConfig({ codexDir, backupDir, port: 8787, model: 'gpt-5-mini' });
    activeToml = await fs.readFile(configPath, 'utf8');
    assert.match(activeToml, /^model = "gpt-5-mini"$/m);
    assert.equal((await getBackupStatus({ codexDir, backupDir })).configuredModel, 'gpt-5-mini');

    // 3. Clear model override while takeover remains active -> reverts top-level model to original "o3"
    await enableProxyConfig({ codexDir, backupDir, port: 8787 });
    activeToml = await fs.readFile(configPath, 'utf8');
    assert.match(activeToml, /^model = "o3"$/m);
    assert.match(activeToml, /^model_provider = "codex_compress"$/m);
    assert.equal((await getBackupStatus({ codexDir, backupDir })).configuredModel, null);

    // 4. Zero-trace restore returns exact original bytes
    await restoreProxyConfig({ codexDir, backupDir });
    assert.equal(await fs.readFile(configPath, 'utf8'), originalContent);

    // 5. Absent config.toml: inject model -> clear model -> delete on restore
    const ws2 = await makeTempWorkspace();
    const cfg2 = path.join(ws2.codexDir, 'config.toml');
    await enableProxyConfig({
      codexDir: ws2.codexDir,
      backupDir: ws2.backupDir,
      port: 8787,
      model: 'gpt-5.3-codex',
    });
    assert.match(await fs.readFile(cfg2, 'utf8'), /^model = "gpt-5\.3-codex"$/m);

    await enableProxyConfig({ codexDir: ws2.codexDir, backupDir: ws2.backupDir, port: 8787 });
    assert.doesNotMatch(await fs.readFile(cfg2, 'utf8'), /^model = /m);

    await restoreProxyConfig({ codexDir: ws2.codexDir, backupDir: ws2.backupDir });
    await assert.rejects(fs.access(cfg2));
  });
});

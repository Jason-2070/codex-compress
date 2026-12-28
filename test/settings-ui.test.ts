import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import vm from 'node:vm';
import {
  defaultSettingsPath,
  loadPersistedSettings,
  maskApiKey,
  savePersistedSettings,
} from '../src/settings-store.ts';
import { renderDashboardHtml } from '../src/ui.ts';
import { resolveStartConfig } from '../dist/cli.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-settings-ui-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('settings-store', () => {
  it('computes defaultSettingsPath from backupDir or homedir fallback', () => {
    const customRoot = path.join('/tmp', 'codex-custom-dir');
    assert.equal(
      defaultSettingsPath(path.join(customRoot, 'backups')),
      path.join(customRoot, 'settings.json'),
    );
    assert.equal(
      defaultSettingsPath(`${path.join(customRoot, 'backups')}/`),
      path.join(customRoot, 'settings.json'),
    );
    assert.equal(
      defaultSettingsPath('/tmp/other-folder'),
      path.join(os.homedir(), '.codex-compress', 'settings.json'),
    );
    assert.equal(
      defaultSettingsPath(),
      path.join(os.homedir(), '.codex-compress', 'settings.json'),
    );
  });

  it('masks API keys safely', () => {
    assert.equal(maskApiKey(undefined), null);
    assert.equal(maskApiKey(''), null);
    assert.equal(maskApiKey('   '), null);
    assert.equal(maskApiKey('short123'), '****');
    assert.equal(maskApiKey('sk-proj-abcdef1234'), 'sk-****1234');
  });

  it('returns {} on ENOENT, saves with 0o600 permissions, merges patches, and clears optional keys', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'nested', 'settings.json');

    // ENOENT returns empty object
    const initial = await loadPersistedSettings(settingsPath);
    assert.deepEqual(initial, {});

    // Save initial settings including API key
    const saved1 = await savePersistedSettings(
      {
        upstreamBaseUrl: 'https://relay.example.com/v1/',
        upstreamApiKey: 'sk-secret-key-9876',
        upstreamModel: 'gpt-5.3-codex',
        turnLimit: 85,
        keepRecentTurns: 8,
        enableRemoteCompact: true,
        compactModel: 'gpt-4.1-mini',
        requestTimeoutMs: 180000,
      },
      {},
      settingsPath,
    );

    assert.equal(saved1.upstreamBaseUrl, 'https://relay.example.com/v1');
    assert.equal(saved1.upstreamApiKey, 'sk-secret-key-9876');
    assert.equal(saved1.upstreamModel, 'gpt-5.3-codex');
    assert.equal(saved1.turnLimit, 85);
    assert.equal(saved1.keepRecentTurns, 8);
    assert.equal(saved1.enableRemoteCompact, true);
    assert.equal(saved1.compactModel, 'gpt-4.1-mini');
    assert.equal(saved1.requestTimeoutMs, 180000);

    // Verify 0o600 file permissions
    const stat1 = await fs.stat(settingsPath);
    assert.equal(stat1.mode & 0o777, 0o600);

    // Partial update preserves existing keys
    const saved2 = await savePersistedSettings({ turnLimit: 75 }, {}, settingsPath);
    assert.equal(saved2.turnLimit, 75);
    assert.equal(saved2.upstreamApiKey, 'sk-secret-key-9876');
    assert.equal(saved2.upstreamModel, 'gpt-5.3-codex');
    assert.equal(saved2.compactModel, 'gpt-4.1-mini');

    // Clear upstreamApiKey, upstreamModel, and compactModel
    const saved3 = await savePersistedSettings(
      {},
      { clearUpstreamApiKey: true, clearUpstreamModel: true, clearCompactModel: true },
      settingsPath,
    );
    assert.equal(saved3.upstreamApiKey, undefined);
    assert.equal(saved3.upstreamModel, undefined);
    assert.equal(saved3.compactModel, undefined);
    assert.equal(saved3.turnLimit, 75);

    const reloaded = await loadPersistedSettings(settingsPath);
    assert.deepEqual(reloaded, {
      upstreamBaseUrl: 'https://relay.example.com/v1',
      turnLimit: 75,
      keepRecentTurns: 8,
      enableRemoteCompact: true,
      requestTimeoutMs: 180000,
    });

    const stat3 = await fs.stat(settingsPath);
    assert.equal(stat3.mode & 0o777, 0o600);
  });
});

describe('renderDashboardHtml', () => {
  it('renders self-contained Chinese dashboard HTML wired to all admin endpoints', () => {
    const html = renderDashboardHtml();

    assert.match(html, /^<!doctype html>/i);
    assert.ok(html.includes('<html lang="zh-CN">'));

    // Zero external CDN script or stylesheet tags
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:\/\//i);
    assert.doesNotMatch(html, /<link[^>]+href=["']https?:\/\//i);

    // Required admin API endpoints
    assert.ok(html.includes('/api/admin/overview'));
    assert.ok(html.includes('/api/admin/events'));
    assert.ok(html.includes('/api/admin/config'));
    assert.ok(html.includes('/api/admin/models'));
    assert.ok(html.includes('/api/admin/codex/enable'));
    assert.ok(html.includes('/api/admin/codex/restore'));
    assert.ok(html.includes('/api/admin/sessions/'));
    assert.ok(html.includes('/api/admin/stats/reset'));

    // Required UI sections and actions
    assert.ok(html.includes('Codex 配置一键接管与无痕还原'));
    assert.ok(html.includes('一键备份并接管 Codex'));
    assert.ok(html.includes('无痕还原原配置'));
    assert.ok(html.includes('活跃会话列表'));
    assert.ok(html.includes('下次请求压缩换新'));
    assert.ok(html.includes('运行参数与中转站热配置'));
    assert.ok(html.includes('id="cfg-upstream-model"'));
    assert.ok(html.includes('id="btn-fetch-models"'));
    assert.ok(html.includes('获取可用模型'));
    assert.ok(html.includes('id="fetched-models-panel"'));
    assert.ok(html.includes('id="cfg-compact-model" list="preset-models"'));
    assert.ok(html.includes('id="preset-models"'));
    assert.ok(html.includes('id="codex-model"'));
    assert.ok(html.includes('id="codex-aligned-threads"'));
    assert.ok(html.includes('历史会话同步: 已对齐 '));
    assert.ok(html.includes('请完全退出并重启一次 Codex 客户端（Cmd+Q 后重开）'));
    assert.ok(html.includes("addEventListener('state'"));
    assert.ok(html.includes('clearUpstreamModel'));
    assert.ok(html.includes('保存并立即生效'));
    assert.ok(html.includes('实时请求与压缩审计日志'));
    assert.ok(html.includes('清空统计与日志'));

    // Compile-check inline dashboard <script> block to guarantee valid JS syntax
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch?.[1], 'Expected inline <script> block in dashboard HTML');
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]!));
  });
});

describe('cli resolveStartConfig', () => {
  it('layers persisted settings below explicit env vars and CLI overrides', async () => {
    const dir = await makeTempDir();
    const backupDir = path.join(dir, 'backups');
    const settingsPath = defaultSettingsPath(backupDir);

    await savePersistedSettings(
      {
        upstreamBaseUrl: 'https://persisted.example.com/v1',
        upstreamApiKey: 'sk-persisted-key',
        upstreamModel: 'gpt-5-persisted',
        turnLimit: 70,
        keepRecentTurns: 4,
      },
      {},
      settingsPath,
    );

    const { config } = await resolveStartConfig(
      {
        backupDir,
        keepRecentTurns: 10, // CLI override wins over persisted (4) and env (8)
      },
      {
        TURN_LIMIT: '80', // env wins over persisted (70)
        KEEP_RECENT_TURNS: '8',
      },
    );

    assert.equal(config.upstreamBaseUrl, 'https://persisted.example.com/v1');
    assert.equal(config.upstreamApiKey, 'sk-persisted-key');
    assert.equal(config.upstreamModel, 'gpt-5-persisted');
    assert.equal(config.turnLimit, 80);
    assert.equal(config.keepRecentTurns, 10);

    // Env and CLI override persisted upstreamModel
    const { config: envModelCfg } = await resolveStartConfig(
      { backupDir },
      { UPSTREAM_MODEL: 'gpt-5-env' },
    );
    assert.equal(envModelCfg.upstreamModel, 'gpt-5-env');

    const { config: cliModelCfg } = await resolveStartConfig(
      { backupDir, upstreamModel: 'gpt-5-cli' },
      { UPSTREAM_MODEL: 'gpt-5-env' },
    );
    assert.equal(cliModelCfg.upstreamModel, 'gpt-5-cli');
  });
});

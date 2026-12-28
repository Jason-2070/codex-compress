import type { IncomingMessage, ServerResponse } from 'node:http';
import { enableProxyConfig, getBackupStatus, restoreProxyConfig } from './codex-backup.js';
import {
  defaultSettingsPath,
  maskApiKey,
  savePersistedSettings,
  type PersistedSettings,
} from './settings-store.js';
import type { SessionStore } from './session-store.js';
import type { StatsCollector } from './stats.js';
import type { ProxyConfig, SanitizedConfig } from './types.js';
import { renderDashboardHtml } from './ui.js';

export interface AdminRouteContext {
  config: ProxyConfig;
  sessionStore: SessionStore;
  stats: StatsCollector;
  codexDir?: string;
  settingsPath?: string;
  getActualPort: () => number;
}

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
}

export function extractModelIdsFromPayload(payload: unknown): string[] {
  const rawItems: unknown[] = [];

  if (Array.isArray(payload)) {
    rawItems.push(...payload);
  } else if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) {
      rawItems.push(...rec.data);
    } else if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
      const nested = rec.data as Record<string, unknown>;
      if (Array.isArray(nested.models)) {
        rawItems.push(...nested.models);
      } else if (Array.isArray(nested.data)) {
        rawItems.push(...nested.data);
      }
    }
    if (Array.isArray(rec.models)) {
      rawItems.push(...rec.models);
    }
  }

  const seen = new Set<string>();
  const models: string[] = [];

  for (const item of rawItems) {
    let candidate: string | undefined;
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      if (typeof entry.id === 'string' && entry.id.trim() !== '') {
        candidate = entry.id.trim();
      } else if (typeof entry.slug === 'string' && entry.slug.trim() !== '') {
        candidate = entry.slug.trim();
      } else if (typeof entry.model === 'string' && entry.model.trim() !== '') {
        candidate = entry.model.trim();
      }
    }

    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      models.push(candidate);
    }
  }

  return models;
}

export function sanitizeConfig(config: ProxyConfig): SanitizedConfig {
  const hasKey = Boolean(config.upstreamApiKey && config.upstreamApiKey.trim().length > 0);
  return {
    port: config.port,
    host: config.host,
    upstreamBaseUrl: config.upstreamBaseUrl,
    hasUpstreamApiKey: hasKey,
    maskedUpstreamApiKey: hasKey ? maskApiKey(config.upstreamApiKey) : null,
    upstreamModel: config.upstreamModel ?? null,
    turnLimit: config.turnLimit,
    keepRecentTurns: config.keepRecentTurns,
    enableRemoteCompact: config.enableRemoteCompact,
    compactModel: config.compactModel ?? null,
    backupDir: config.backupDir,
    requestTimeoutMs: config.requestTimeoutMs,
  };
}

function isAllowedOrigin(
  req: IncomingMessage,
  config: ProxyConfig,
  actualPort: number,
): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return true; // Non-browser / CLI / same-origin requests without Origin
  const originRaw = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!originRaw) return true;

  let originUrl: URL;
  try {
    originUrl = new URL(originRaw);
  } catch {
    return false;
  }

  const hostHeaderRaw = req.headers.host;
  const hostHeader = Array.isArray(hostHeaderRaw) ? hostHeaderRaw[0] : hostHeaderRaw;
  if (hostHeader && originUrl.host.toLowerCase() === hostHeader.toLowerCase()) {
    return true;
  }

  const allowedHostnames = new Set([...LOOPBACK_HOSTS, config.host.toLowerCase()]);
  if (!allowedHostnames.has(originUrl.hostname.toLowerCase())) {
    return false;
  }

  const effectiveOriginPort =
    originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80');
  if (actualPort > 0 && effectiveOriginPort === String(actualPort)) {
    return true;
  }

  return false;
}

/**
 * Attempts to handle Web UI (`/`, `/ui`) and Admin API (`/api/admin/*`) routes.
 * Returns `true` if the request was handled, `false` otherwise.
 */
export async function tryHandleAdminRoute(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AdminRouteContext,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const urlPath = (req.url ?? '/').split('?')[0] ?? '/';

  if (method === 'GET' && (urlPath === '/' || urlPath === '/ui')) {
    sendHtml(res, renderDashboardHtml());
    return true;
  }

  if (!urlPath.startsWith('/api/admin/')) {
    return false;
  }

  const actualPort = ctx.getActualPort();

  // Browser CSRF protection on mutating endpoints
  if (MUTATING_METHODS.has(method) && !isAllowedOrigin(req, ctx.config, actualPort)) {
    sendJson(res, 403, {
      error: {
        message: 'Forbidden: cross-origin admin mutation blocked.',
        code: 'csrf_forbidden',
      },
    });
    return true;
  }

  // GET /api/admin/overview
  if (method === 'GET' && urlPath === '/api/admin/overview') {
    const codex = await getBackupStatus({
      ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
      backupDir: ctx.config.backupDir,
    });
    sendJson(res, 200, {
      stats: ctx.stats.getSnapshot(ctx.sessionStore.listSessions()),
      config: sanitizeConfig(ctx.config),
      codex,
    });
    return true;
  }

  // GET /api/admin/events (SSE live audit feed)
  if (method === 'GET' && urlPath === '/api/admin/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    const unsubscribeAudit = ctx.stats.subscribe((ev) => {
      if (!res.writableEnded) {
        res.write(`event: audit\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    });

    const unsubscribeState = ctx.stats.subscribeState(() => {
      if (!res.writableEnded) {
        res.write('event: state\ndata: {}\n\n');
      }
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 15_000);
    heartbeat.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      unsubscribeAudit();
      unsubscribeState();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    return true;
  }

  // PATCH /api/admin/config
  if (method === 'PATCH' && urlPath === '/api/admin/config') {
    const raw = await readBodyText(req);
    let body: Record<string, unknown>;
    try {
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object');
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendJson(res, 400, {
        error: { message: 'Invalid JSON payload', code: 'invalid_json' },
      });
      return true;
    }

    const patch: PersistedSettings = {};
    let clearUpstreamApiKey = false;
    let clearCompactModel = false;
    let clearUpstreamModel = false;

    if (body.upstreamBaseUrl !== undefined) {
      if (typeof body.upstreamBaseUrl !== 'string' || body.upstreamBaseUrl.trim() === '') {
        sendJson(res, 400, {
          error: { message: 'upstreamBaseUrl must be a non-empty string', code: 'invalid_config' },
        });
        return true;
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(body.upstreamBaseUrl.trim());
      } catch {
        sendJson(res, 400, {
          error: { message: 'upstreamBaseUrl must be a valid HTTP/HTTPS URL', code: 'invalid_config' },
        });
        return true;
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        sendJson(res, 400, {
          error: { message: 'upstreamBaseUrl must start with http:// or https://', code: 'invalid_config' },
        });
        return true;
      }
      patch.upstreamBaseUrl = body.upstreamBaseUrl.trim().replace(/\/+$/, '');
    }

    if (body.turnLimit !== undefined) {
      if (
        typeof body.turnLimit !== 'number' ||
        !Number.isInteger(body.turnLimit) ||
        body.turnLimit < 1
      ) {
        sendJson(res, 400, {
          error: { message: 'turnLimit must be an integer >= 1', code: 'invalid_config' },
        });
        return true;
      }
      patch.turnLimit = body.turnLimit;
    }

    if (body.keepRecentTurns !== undefined) {
      if (
        typeof body.keepRecentTurns !== 'number' ||
        !Number.isInteger(body.keepRecentTurns) ||
        body.keepRecentTurns < 1
      ) {
        sendJson(res, 400, {
          error: { message: 'keepRecentTurns must be an integer >= 1', code: 'invalid_config' },
        });
        return true;
      }
      patch.keepRecentTurns = body.keepRecentTurns;
    }

    if (body.requestTimeoutMs !== undefined) {
      if (
        typeof body.requestTimeoutMs !== 'number' ||
        !Number.isInteger(body.requestTimeoutMs) ||
        body.requestTimeoutMs < 1000
      ) {
        sendJson(res, 400, {
          error: {
            message: 'requestTimeoutMs must be an integer >= 1000',
            code: 'invalid_config',
          },
        });
        return true;
      }
      patch.requestTimeoutMs = body.requestTimeoutMs;
    }

    if (body.enableRemoteCompact !== undefined) {
      if (typeof body.enableRemoteCompact !== 'boolean') {
        sendJson(res, 400, {
          error: { message: 'enableRemoteCompact must be a boolean', code: 'invalid_config' },
        });
        return true;
      }
      patch.enableRemoteCompact = body.enableRemoteCompact;
    }

    if (body.clearUpstreamApiKey === true) {
      clearUpstreamApiKey = true;
    } else if (typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim() !== '') {
      patch.upstreamApiKey = body.upstreamApiKey.trim();
    }

    if (body.upstreamModel !== undefined && typeof body.upstreamModel !== 'string') {
      sendJson(res, 400, {
        error: { message: 'upstreamModel must be a string', code: 'invalid_config' },
      });
      return true;
    }

    if (body.clearUpstreamModel === true) {
      clearUpstreamModel = true;
    } else if (typeof body.upstreamModel === 'string') {
      const trimmedUpstreamModel = body.upstreamModel.trim();
      if (trimmedUpstreamModel === '') {
        clearUpstreamModel = true;
      } else {
        patch.upstreamModel = trimmedUpstreamModel;
      }
    }

    if (body.clearCompactModel === true) {
      clearCompactModel = true;
    } else if (typeof body.compactModel === 'string') {
      const trimmedModel = body.compactModel.trim();
      if (trimmedModel === '') {
        clearCompactModel = true;
      } else {
        patch.compactModel = trimmedModel;
      }
    }

    // Mutate live config in-place
    if (patch.upstreamBaseUrl !== undefined) ctx.config.upstreamBaseUrl = patch.upstreamBaseUrl;
    if (patch.turnLimit !== undefined) ctx.config.turnLimit = patch.turnLimit;
    if (patch.keepRecentTurns !== undefined) ctx.config.keepRecentTurns = patch.keepRecentTurns;
    if (patch.requestTimeoutMs !== undefined) ctx.config.requestTimeoutMs = patch.requestTimeoutMs;
    if (patch.enableRemoteCompact !== undefined) {
      ctx.config.enableRemoteCompact = patch.enableRemoteCompact;
    }
    if (clearUpstreamApiKey) {
      delete ctx.config.upstreamApiKey;
    } else if (patch.upstreamApiKey !== undefined) {
      ctx.config.upstreamApiKey = patch.upstreamApiKey;
    }
    if (clearUpstreamModel) {
      delete ctx.config.upstreamModel;
    } else if (patch.upstreamModel !== undefined) {
      ctx.config.upstreamModel = patch.upstreamModel;
    }
    if (clearCompactModel) {
      delete ctx.config.compactModel;
    } else if (patch.compactModel !== undefined) {
      ctx.config.compactModel = patch.compactModel;
    }

    const resolvedSettingsPath = ctx.settingsPath ?? defaultSettingsPath(ctx.config.backupDir);
    await savePersistedSettings(
      patch,
      { clearUpstreamApiKey, clearCompactModel, clearUpstreamModel },
      resolvedSettingsPath,
    );

    if (patch.upstreamModel !== undefined || clearUpstreamModel) {
      const codexStatus = await getBackupStatus({
        ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
        backupDir: ctx.config.backupDir,
      });
      if (codexStatus.active) {
        const portForConfig = actualPort > 0 ? actualPort : ctx.config.port || 8787;
        await enableProxyConfig({
          ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
          backupDir: ctx.config.backupDir,
          port: portForConfig,
          host: ctx.config.host,
          ...(ctx.config.upstreamModel ? { model: ctx.config.upstreamModel } : {}),
        });
      }
    }

    ctx.stats.addEvent({
      type: 'config',
      message: 'Updated proxy configuration',
      details: {
        upstreamBaseUrl: ctx.config.upstreamBaseUrl,
        upstreamModel: ctx.config.upstreamModel ?? null,
        turnLimit: ctx.config.turnLimit,
        keepRecentTurns: ctx.config.keepRecentTurns,
        enableRemoteCompact: ctx.config.enableRemoteCompact,
        compactModel: ctx.config.compactModel ?? null,
        requestTimeoutMs: ctx.config.requestTimeoutMs,
      },
    });

    sendJson(res, 200, {
      ok: true,
      config: sanitizeConfig(ctx.config),
    });
    return true;
  }

  // POST /api/admin/codex/enable
  if (method === 'POST' && urlPath === '/api/admin/codex/enable') {
    const raw = await readBodyText(req);
    let body: Record<string, unknown> = {};
    if (raw.trim() !== '') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected JSON object');
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          error: { message: 'Invalid JSON payload', code: 'invalid_json' },
        });
        return true;
      }
    }

    const modelToUse =
      typeof body.model === 'string' && body.model.trim().length > 0
        ? body.model.trim()
        : ctx.config.upstreamModel;

    const portForConfig = actualPort > 0 ? actualPort : ctx.config.port || 8787;
    const result = await enableProxyConfig({
      ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
      backupDir: ctx.config.backupDir,
      port: portForConfig,
      host: ctx.config.host,
      ...(modelToUse ? { model: modelToUse } : {}),
    });
    const codex = await getBackupStatus({
      ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
      backupDir: ctx.config.backupDir,
    });
    ctx.stats.addEvent({
      type: 'codex',
      message: result.alreadyEnabled
        ? 'Updated active Codex proxy configuration'
        : 'Backed up Codex config.toml and enabled proxy takeover',
      details: {
        configPath: result.configPath,
        alreadyEnabled: result.alreadyEnabled,
        proxyBaseUrl: codex.proxyBaseUrl,
      },
    });
    sendJson(res, 200, { ok: true, result, codex });
    return true;
  }

  // POST /api/admin/codex/restore
  if (method === 'POST' && urlPath === '/api/admin/codex/restore') {
    const result = await restoreProxyConfig({
      ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
      backupDir: ctx.config.backupDir,
    });
    const codex = await getBackupStatus({
      ...(ctx.codexDir ? { codexDir: ctx.codexDir } : {}),
      backupDir: ctx.config.backupDir,
    });
    ctx.stats.addEvent({
      type: 'codex',
      message: result.restored
        ? 'Restored original Codex config.toml with zero trace'
        : 'No active Codex backup found to restore',
      details: {
        configPath: result.configPath,
        restored: result.restored,
        existedBefore: result.existedBefore,
      },
    });
    sendJson(res, 200, { ok: true, result, codex });
    return true;
  }

  // POST /api/admin/models (probe upstream /models with unsaved form overrides or saved config)
  if (method === 'POST' && urlPath === '/api/admin/models') {
    const raw = await readBodyText(req);
    let body: Record<string, unknown> = {};
    if (raw.trim() !== '') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected JSON object');
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, {
          error: { message: 'Invalid JSON payload', code: 'invalid_json' },
        });
        return true;
      }
    }

    let targetBaseUrl = ctx.config.upstreamBaseUrl.replace(/\/+$/, '');
    if (body.upstreamBaseUrl !== undefined) {
      if (typeof body.upstreamBaseUrl !== 'string') {
        sendJson(res, 400, {
          error: { message: 'upstreamBaseUrl must be a string', code: 'invalid_config' },
        });
        return true;
      }
      const trimmedUrl = body.upstreamBaseUrl.trim();
      if (trimmedUrl !== '') {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(trimmedUrl);
        } catch {
          sendJson(res, 400, {
            error: {
              message: 'upstreamBaseUrl must be a valid HTTP/HTTPS URL',
              code: 'invalid_config',
            },
          });
          return true;
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          sendJson(res, 400, {
            error: {
              message: 'upstreamBaseUrl must start with http:// or https://',
              code: 'invalid_config',
            },
          });
          return true;
        }
        targetBaseUrl = trimmedUrl.replace(/\/+$/, '');
      }
    }

    if (body.upstreamApiKey !== undefined && typeof body.upstreamApiKey !== 'string') {
      sendJson(res, 400, {
        error: { message: 'upstreamApiKey must be a string', code: 'invalid_config' },
      });
      return true;
    }

    const clearKey = body.clearUpstreamApiKey === true;
    let apiKey: string | undefined;
    if (!clearKey && typeof body.upstreamApiKey === 'string' && body.upstreamApiKey.trim().length > 0) {
      apiKey = body.upstreamApiKey.trim();
    } else if (!clearKey && ctx.config.upstreamApiKey && ctx.config.upstreamApiKey.trim().length > 0) {
      apiKey = ctx.config.upstreamApiKey.trim();
    }

    const sourceUrl = `${targetBaseUrl}/models`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(sourceUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(Math.min(ctx.config.requestTimeoutMs, 10_000)),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      sendJson(res, 502, {
        error: {
          message: `获取模型列表失败: ${reason}`,
          code: 'upstream_models_error',
        },
      });
      return true;
    }

    if (
      upstreamRes.status === 404 ||
      upstreamRes.status === 405 ||
      upstreamRes.status === 501
    ) {
      sendJson(res, 502, {
        error: {
          message: `该中转站未开放 /models 模型列表接口 (HTTP ${upstreamRes.status})，请直接手动填写模型名称`,
          code: 'models_endpoint_unsupported',
          upstreamStatus: upstreamRes.status,
        },
      });
      return true;
    }

    if (upstreamRes.status === 401 || upstreamRes.status === 403) {
      sendJson(res, 502, {
        error: {
          message: `中转站 API Key 鉴权失败 (HTTP ${upstreamRes.status})，请检查 API Key`,
          code: 'upstream_auth_failed',
          upstreamStatus: upstreamRes.status,
        },
      });
      return true;
    }

    const text = await upstreamRes.text();
    if (!upstreamRes.ok) {
      let detail = `HTTP ${upstreamRes.status}`;
      try {
        const errJson = JSON.parse(text) as Record<string, unknown>;
        const errObj =
          errJson && typeof errJson.error === 'object' && errJson.error !== null
            ? (errJson.error as Record<string, unknown>)
            : null;
        const msg =
          (typeof errObj?.message === 'string' && errObj.message) ||
          (typeof errJson?.message === 'string' && errJson.message);
        if (msg) detail = `${msg} (HTTP ${upstreamRes.status})`;
      } catch {
        // ignore non-JSON error body
      }
      sendJson(res, 502, {
        error: {
          message: `获取模型列表失败: ${detail}`,
          code: 'upstream_models_error',
          upstreamStatus: upstreamRes.status,
        },
      });
      return true;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(text);
    } catch {
      sendJson(res, 502, {
        error: {
          message: '获取模型列表失败: 中转站返回的不是有效 JSON 数据，请检查接口地址是否正确',
          code: 'upstream_models_error',
        },
      });
      return true;
    }

    const models = extractModelIdsFromPayload(parsedPayload);
    sendJson(res, 200, {
      ok: true,
      models,
      count: models.length,
      sourceUrl,
    });
    return true;
  }

  // POST /api/admin/stats/reset
  if (method === 'POST' && urlPath === '/api/admin/stats/reset') {
    ctx.stats.reset();
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /api/admin/sessions/:id/rollover
  const rolloverMatch = urlPath.match(/^\/api\/admin\/sessions\/([^/]+)\/rollover$/);
  if (method === 'POST' && rolloverMatch?.[1]) {
    const id = decodeURIComponent(rolloverMatch[1]);
    const session = ctx.sessionStore.markForceRollover(id);
    if (!session) {
      sendJson(res, 404, {
        error: { message: `Session not found: ${id}`, code: 'session_not_found' },
      });
      return true;
    }
    ctx.stats.addEvent({
      type: 'config',
      sessionId: id,
      message: `Scheduled manual rollover on next request for session ${id}`,
    });
    sendJson(res, 200, { ok: true, sessionId: id });
    return true;
  }

  // POST /api/admin/sessions/:id/reset
  const resetMatch = urlPath.match(/^\/api\/admin\/sessions\/([^/]+)\/reset$/);
  if (method === 'POST' && resetMatch?.[1]) {
    const id = decodeURIComponent(resetMatch[1]);
    const session = ctx.sessionStore.resetSession(id);
    if (!session) {
      sendJson(res, 404, {
        error: { message: `Session not found: ${id}`, code: 'session_not_found' },
      });
      return true;
    }
    ctx.stats.addEvent({
      type: 'config',
      sessionId: id,
      message: `Reset session counter and prefix for session ${id}`,
    });
    sendJson(res, 200, { ok: true, sessionId: id });
    return true;
  }

  // DELETE /api/admin/sessions/:id
  const deleteMatch = urlPath.match(/^\/api\/admin\/sessions\/([^/]+)$/);
  if (method === 'DELETE' && deleteMatch?.[1]) {
    const id = decodeURIComponent(deleteMatch[1]);
    const deleted = ctx.sessionStore.deleteSession(id);
    ctx.stats.addEvent({
      type: 'config',
      sessionId: id,
      message: deleted ? `Deleted session ${id}` : `Delete requested for unknown session ${id}`,
    });
    sendJson(res, 200, { ok: true, deleted });
    return true;
  }

  sendJson(res, 404, {
    error: { message: `Unknown admin endpoint: ${method} ${urlPath}`, code: 'not_found' },
  });
  return true;
}

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { loadConfig } from '../dist/config.js';
import { createProxyServer } from '../dist/server.js';
import { SessionStore } from '../dist/session-store.js';
import { StatsCollector } from '../dist/stats.js';

interface RecordedFetchCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

class MockServerResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | string[]> = {};
  headersSent = false;
  writableEnded = false;
  private chunks: Buffer[] = [];

  writeHead(statusCode: number, headers?: Record<string, string | string[]>): this {
    this.statusCode = statusCode;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        this.headers[k.toLowerCase()] = v;
      }
    }
    this.headersSent = true;
    return this;
  }

  write(chunk: string | Buffer): boolean {
    if (!this.headersSent) this.headersSent = true;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.chunks.push(buf);
    this.emit('chunk', buf.toString('utf8'));
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) {
      this.write(chunk);
    }
    this.writableEnded = true;
    this.emit('finish');
    this.emit('close');
    return this;
  }

  bodyText(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function makeSseStreamWithUsage(
  responseId: string,
  text: string,
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chunks = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: responseId, status: 'in_progress' } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant' } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: responseId, status: 'completed', usage } })}\n\n`,
  ];
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

async function dispatchRequest(
  server: http.Server,
  opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string | string[]>; body: string }> {
  const reqStream = new PassThrough() as PassThrough & {
    method?: string;
    url?: string;
    headers?: http.IncomingHttpHeaders;
  };
  reqStream.method = opts.method;
  reqStream.url = opts.url;
  reqStream.headers = opts.headers ?? {};

  const res = new MockServerResponse();
  const finished = new Promise<void>((resolve) => res.once('finish', resolve));

  server.emit(
    'request',
    reqStream as unknown as http.IncomingMessage,
    res as unknown as http.ServerResponse,
  );

  if (opts.body !== undefined) {
    reqStream.end(JSON.stringify(opts.body));
  } else {
    reqStream.end();
  }

  await finished;
  return { status: res.statusCode, headers: res.headers, body: res.bodyText() };
}

describe('web control panel & admin API', () => {
  const originalFetch = globalThis.fetch;
  const tempDirs: string[] = [];

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  async function makeTempPaths() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-admin-test-'));
    tempDirs.push(root);
    const codexDir = path.join(root, '.codex');
    const backupDir = path.join(root, '.codex-compress', 'backups');
    const settingsPath = path.join(root, '.codex-compress', 'settings.json');
    await fs.mkdir(codexDir, { recursive: true });
    return { root, codexDir, backupDir, settingsPath };
  }

  function mockUpstreamFetch(
    handler: (call: RecordedFetchCall) => Response | Promise<Response>,
  ): RecordedFetchCall[] {
    const calls: RecordedFetchCall[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const call: RecordedFetchCall = { url, headers, body };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;
    return calls;
  }

  it('serves HTML dashboard on GET / and GET /ui', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const config = loadConfig({ port: 8787, backupDir });
    const server = createProxyServer(config, { codexDir, settingsPath });

    for (const route of ['/', '/ui']) {
      const res = await dispatchRequest(server, { method: 'GET', url: route });
      assert.equal(res.status, 200);
      assert.ok(String(res.headers['content-type']).includes('text/html'));
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.ok(res.body.toLowerCase().includes('<!doctype html>'));
      assert.ok(res.body.includes('/api/admin/overview'));
    }
  });

  it('extracts SSE token usage into /api/admin/overview live stats', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    mockUpstreamFetch(() =>
      new Response(
        makeSseStreamWithUsage('resp_usage_1', 'Hello!', {
          input_tokens: 120,
          output_tokens: 45,
          total_tokens: 165,
          input_tokens_details: { cached_tokens: 80 },
          output_tokens_details: { reasoning_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      ),
    );

    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://relay.example.com/v1',
      backupDir,
    });
    const server = createProxyServer(config, { codexDir, settingsPath });

    const proxyRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-stats-1' },
      body: {
        model: 'gpt-5',
        stream: true,
        input: [{ role: 'user', content: 'Count tokens' }],
      },
    });
    assert.equal(proxyRes.status, 200);

    const overviewRes = await dispatchRequest(server, {
      method: 'GET',
      url: '/api/admin/overview',
    });
    assert.equal(overviewRes.status, 200);
    const overview = JSON.parse(overviewRes.body) as {
      stats: {
        totals: {
          requests: number;
          turns: number;
          inFlight: number;
          tokenUsage: {
            inputTokens: number;
            outputTokens: number;
            totalTokens: number;
            cachedTokens: number;
            reasoningTokens: number;
          };
        };
        sessions: Array<{
          virtualSessionId: string;
          turnCount: number;
          lastModel: string | null;
          tokenUsage: { inputTokens: number; cachedTokens: number; reasoningTokens: number };
        }>;
      };
    };

    assert.equal(overview.stats.totals.requests, 1);
    assert.equal(overview.stats.totals.turns, 1);
    assert.equal(overview.stats.totals.inFlight, 0);
    assert.deepEqual(overview.stats.totals.tokenUsage, {
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      cachedTokens: 80,
      reasoningTokens: 20,
    });
    assert.equal(overview.stats.sessions.length, 1);
    assert.equal(overview.stats.sessions[0]?.virtualSessionId, 'sess-stats-1');
    assert.equal(overview.stats.sessions[0]?.lastModel, 'gpt-5');
    assert.equal(overview.stats.sessions[0]?.tokenUsage.cachedTokens, 80);
  });

  it('hot-updates config via PATCH /api/admin/config, persists settings, and masks API key', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://old-relay.example.com/v1',
      turnLimit: 90,
      backupDir,
    });
    const server = createProxyServer(config, { codexDir, settingsPath });

    const patchRes = await dispatchRequest(server, {
      method: 'PATCH',
      url: '/api/admin/config',
      headers: { 'content-type': 'application/json' },
      body: {
        upstreamBaseUrl: 'https://new-relay.example.com/v1/',
        upstreamApiKey: 'sk-secret-key-9876',
        turnLimit: 42,
        keepRecentTurns: 4,
        enableRemoteCompact: true,
        compactModel: 'gpt-5-mini',
        requestTimeoutMs: 120000,
      },
    });

    assert.equal(patchRes.status, 200);
    const payload = JSON.parse(patchRes.body) as {
      ok: boolean;
      config: {
        upstreamBaseUrl: string;
        hasUpstreamApiKey: boolean;
        maskedUpstreamApiKey: string | null;
        turnLimit: number;
        keepRecentTurns: number;
        enableRemoteCompact: boolean;
        compactModel: string | null;
        requestTimeoutMs: number;
      };
    };

    assert.equal(payload.ok, true);
    assert.equal(payload.config.upstreamBaseUrl, 'https://new-relay.example.com/v1');
    assert.equal(payload.config.turnLimit, 42);
    assert.equal(config.turnLimit, 42);
    assert.equal(payload.config.hasUpstreamApiKey, true);
    assert.ok(payload.config.maskedUpstreamApiKey);
    assert.ok(!payload.config.maskedUpstreamApiKey.includes('secret-key'));
    assert.ok(!patchRes.body.includes('sk-secret-key-9876'));

    const savedFile = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(savedFile.turnLimit, 42);
    assert.equal(savedFile.upstreamApiKey, 'sk-secret-key-9876');

    // Clear API key
    const clearRes = await dispatchRequest(server, {
      method: 'PATCH',
      url: '/api/admin/config',
      headers: { 'content-type': 'application/json' },
      body: { clearUpstreamApiKey: true },
    });
    assert.equal(clearRes.status, 200);
    const cleared = JSON.parse(clearRes.body) as {
      config: { hasUpstreamApiKey: boolean; maskedUpstreamApiKey: string | null };
    };
    assert.equal(cleared.config.hasUpstreamApiKey, false);
    assert.equal(cleared.config.maskedUpstreamApiKey, null);
  });

  it('triggers manual compression rollover on next request via POST /api/admin/sessions/:id/rollover', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    let callCount = 0;
    const calls = mockUpstreamFetch((call) => {
      callCount += 1;
      if (call.body.stream === false) {
        return new Response(
          JSON.stringify({
            id: 'resp_manual_sum',
            output_text: '<session_summary>Manual force summary</session_summary>',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        makeSseStreamWithUsage(`resp_${callCount}`, 'ok', {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      );
    });

    const sessionStore = new SessionStore();
    const stats = new StatsCollector();
    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://relay.example.com/v1',
      turnLimit: 90,
      keepRecentTurns: 1,
      backupDir,
    });
    const server = createProxyServer(config, { sessionStore, stats, codexDir, settingsPath });

    // Turn 1 creates the session
    await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess/manual-1' },
      body: {
        model: 'gpt-5',
        stream: true,
        input: [{ role: 'user', content: 'turn 1' }],
      },
    });

    // Schedule manual rollover via Admin API (with URL-encoded session ID)
    const forceRes = await dispatchRequest(server, {
      method: 'POST',
      url: `/api/admin/sessions/${encodeURIComponent('sess/manual-1')}/rollover`,
    });
    assert.equal(forceRes.status, 200);

    // Turn 2 must compress and rotate upstream session immediately despite turnCount (1) < turnLimit (90)
    await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess/manual-1' },
      body: {
        model: 'gpt-5',
        stream: true,
        input: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'reply 1' },
          { role: 'user', content: 'turn 2' },
        ],
      },
    });

    const streamCalls = calls.filter((c) => c.body.stream !== false);
    assert.equal(streamCalls.length, 2);
    assert.notEqual(
      streamCalls[0]?.headers['session-id'],
      streamCalls[1]?.headers['session-id'],
      'upstream session-id must rotate on manual rollover',
    );

    const snapshot = stats.getSnapshot(sessionStore.listSessions());
    assert.equal(snapshot.totals.rollovers, 1);
    assert.equal(snapshot.totals.manualRollovers, 1);

    // Reset session counter & prefix
    const resetRes = await dispatchRequest(server, {
      method: 'POST',
      url: `/api/admin/sessions/${encodeURIComponent('sess/manual-1')}/reset`,
    });
    assert.equal(resetRes.status, 200);
    assert.equal(sessionStore.getSession('sess/manual-1')?.turnCount, 0);

    // Delete session
    const delRes = await dispatchRequest(server, {
      method: 'DELETE',
      url: `/api/admin/sessions/${encodeURIComponent('sess/manual-1')}`,
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(JSON.parse(delRes.body), { ok: true, deleted: true });

    // 404 when rolling over or resetting deleted/unknown session
    const missingRollover = await dispatchRequest(server, {
      method: 'POST',
      url: `/api/admin/sessions/${encodeURIComponent('sess/manual-1')}/rollover`,
    });
    assert.equal(missingRollover.status, 404);

    // Reset stats & audit log
    const resetStatsRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/stats/reset',
    });
    assert.equal(resetStatsRes.status, 200);
    assert.equal(stats.getSnapshot(sessionStore.listSessions()).totals.requests, 0);
  });

  it('performs zero-trace Codex config enable & restore round-trip via HTTP API', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const configTomlPath = path.join(codexDir, 'config.toml');
    const originalToml = '# Custom user Codex config\nmodel = "gpt-5"\napproval_policy = "on-request"\n';
    await fs.writeFile(configTomlPath, originalToml, { mode: 0o600 });

    const config = loadConfig({ port: 18787, backupDir });
    const server = createProxyServer(config, { codexDir, settingsPath });

    // Enable takeover
    const enableRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/codex/enable',
    });
    assert.equal(enableRes.status, 200);
    const enabledToml = await fs.readFile(configTomlPath, 'utf8');
    assert.ok(enabledToml.includes('model_provider = "codex_compress"'));
    assert.ok(enabledToml.includes('http://127.0.0.1:18787/v1'));

    // Restore original with zero trace
    const restoreRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/codex/restore',
    });
    assert.equal(restoreRes.status, 200);
    const restoredToml = await fs.readFile(configTomlPath, 'utf8');
    assert.equal(restoredToml, originalToml);

    const overviewRes = await dispatchRequest(server, {
      method: 'GET',
      url: '/api/admin/overview',
    });
    const overview = JSON.parse(overviewRes.body) as { codex: { active: boolean } };
    assert.equal(overview.codex.active, false);
  });

  it('overrides outgoing /v1/responses model via upstreamModel, syncs active config.toml, clears back to passthrough, and restores zero-trace', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const configTomlPath = path.join(codexDir, 'config.toml');
    const originalToml = '# User original config\nmodel = "gpt-4.1"\napproval_policy = "on-request"\n';
    await fs.writeFile(configTomlPath, originalToml, { mode: 0o600 });

    const calls = mockUpstreamFetch((call) =>
      new Response(
        makeSseStreamWithUsage(`resp_${String(call.body.model)}`, 'ok', {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      ),
    );

    const config = loadConfig({
      port: 18788,
      upstreamBaseUrl: 'https://relay.example.com/v1',
      backupDir,
    });
    const server = createProxyServer(config, { codexDir, settingsPath });

    // 1. Enable Codex takeover
    const enableRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/codex/enable',
    });
    assert.equal(enableRes.status, 200);

    // 2. Set upstreamModel via PATCH /api/admin/config
    const patchModelRes = await dispatchRequest(server, {
      method: 'PATCH',
      url: '/api/admin/config',
      headers: { 'content-type': 'application/json' },
      body: { upstreamModel: 'gpt-5.3-codex' },
    });
    assert.equal(patchModelRes.status, 200);
    const patchedPayload = JSON.parse(patchModelRes.body) as {
      config: { upstreamModel: string | null };
    };
    assert.equal(patchedPayload.config.upstreamModel, 'gpt-5.3-codex');

    // Verify active config.toml was synced with top-level model = "gpt-5.3-codex"
    const syncedToml = await fs.readFile(configTomlPath, 'utf8');
    assert.ok(syncedToml.includes('model = "gpt-5.3-codex"'));
    assert.ok(syncedToml.includes('model_provider = "codex_compress"'));

    // Send /v1/responses with client model "gpt-5" -> upstream must receive "gpt-5.3-codex"
    await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-model-override' },
      body: {
        model: 'gpt-5',
        stream: true,
        input: [{ role: 'user', content: 'test override' }],
      },
    });
    assert.equal(calls.at(-1)?.body.model, 'gpt-5.3-codex');

    // 3. Clear upstreamModel (empty string) -> passthrough restored & config.toml reverted to pre-override base
    const clearModelRes = await dispatchRequest(server, {
      method: 'PATCH',
      url: '/api/admin/config',
      headers: { 'content-type': 'application/json' },
      body: { upstreamModel: '' },
    });
    assert.equal(clearModelRes.status, 200);
    const clearedPayload = JSON.parse(clearModelRes.body) as {
      config: { upstreamModel: string | null };
    };
    assert.equal(clearedPayload.config.upstreamModel, null);

    const clearedToml = await fs.readFile(configTomlPath, 'utf8');
    assert.ok(clearedToml.includes('model = "gpt-4.1"'));
    assert.ok(!clearedToml.includes('gpt-5.3-codex'));

    // Send /v1/responses with client model "o3" -> upstream must receive "o3"
    await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-model-override' },
      body: {
        model: 'o3',
        stream: true,
        input: [
          { role: 'user', content: 'test override' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'test passthrough' },
        ],
      },
    });
    assert.equal(calls.at(-1)?.body.model, 'o3');

    // 4. Restore Codex config -> exact byte-for-byte originalToml with zero trace
    const restoreRes = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/codex/restore',
    });
    assert.equal(restoreRes.status, 200);
    const restoredToml = await fs.readFile(configTomlPath, 'utf8');
    assert.equal(restoredToml, originalToml);
  });

  it('blocks cross-origin CSRF mutations with 403 while allowing matching same-host Origin', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const config = loadConfig({ port: 8787, backupDir });
    const server = createProxyServer(config, { codexDir, settingsPath });

    const blocked = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/stats/reset',
      headers: {
        host: '127.0.0.1:8787',
        origin: 'https://evil.example.com',
      },
    });
    assert.equal(blocked.status, 403);

    const wrongPort = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/stats/reset',
      headers: {
        host: '127.0.0.1:8787',
        origin: 'http://127.0.0.1:9999',
      },
    });
    assert.equal(wrongPort.status, 403);

    const allowed = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/stats/reset',
      headers: {
        host: '127.0.0.1:8787',
        origin: 'http://127.0.0.1:8787',
      },
    });
    assert.equal(allowed.status, 200);
  });

  it('streams live audit events over GET /api/admin/events SSE', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const stats = new StatsCollector();
    const config = loadConfig({ port: 8787, backupDir });
    const server = createProxyServer(config, { stats, codexDir, settingsPath });

    const reqStream = new PassThrough() as PassThrough & {
      method?: string;
      url?: string;
      headers?: http.IncomingHttpHeaders;
    };
    reqStream.method = 'GET';
    reqStream.url = '/api/admin/events';
    reqStream.headers = {};

    const res = new MockServerResponse();
    server.emit(
      'request',
      reqStream as unknown as http.IncomingMessage,
      res as unknown as http.ServerResponse,
    );

    stats.addEvent({ type: 'config', message: 'Live SSE test event' });
    const text = res.bodyText();
    assert.ok(text.includes('event: audit'));
    assert.ok(text.includes('Live SSE test event'));

    reqStream.emit('close');
  });

  it('exposes in-flight streaming requests immediately in /api/admin/overview stats.sessions before upstream SSE completes', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    const stats = new StatsCollector();
    const sessionStore = new SessionStore();

    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    let upstreamStartedResolve!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => {
      upstreamStartedResolve = resolve;
    });

    mockUpstreamFetch(() => {
      upstreamStartedResolve();
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_inflight', status: 'in_progress' } })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant' } })}\n\n`,
            ),
          );
          await streamGate;
          controller.enqueue(
            encoder.encode(
              `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_inflight', status: 'completed', usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://relay.example.com/v1',
      backupDir,
    });
    const server = createProxyServer(config, { sessionStore, stats, codexDir, settingsPath });

    // Also attach an SSE /api/admin/events client to confirm live `event: state` fires on request arrival
    const sseReq = new PassThrough() as PassThrough & {
      method?: string;
      url?: string;
      headers?: http.IncomingHttpHeaders;
    };
    sseReq.method = 'GET';
    sseReq.url = '/api/admin/events';
    sseReq.headers = {};
    const sseRes = new MockServerResponse();
    server.emit(
      'request',
      sseReq as unknown as http.IncomingMessage,
      sseRes as unknown as http.ServerResponse,
    );

    // Start in-flight /v1/responses request without awaiting completion yet
    const inFlightPromise = dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-inflight-live' },
      body: {
        model: 'gpt-5.3-codex',
        stream: true,
        input: [{ role: 'user', content: 'long running task' }],
      },
    });

    await upstreamStarted;

    // Query /api/admin/overview while SSE stream is still open!
    const midOverviewRes = await dispatchRequest(server, {
      method: 'GET',
      url: '/api/admin/overview',
    });
    assert.equal(midOverviewRes.status, 200);
    const midOverview = JSON.parse(midOverviewRes.body) as {
      stats: {
        totals: { requests: number; inFlight: number };
        sessions: Array<{ virtualSessionId: string; inFlight: number; lastModel: string | null }>;
      };
    };
    assert.equal(midOverview.stats.totals.requests, 1);
    assert.equal(midOverview.stats.totals.inFlight, 1);
    assert.equal(midOverview.stats.sessions.length, 1);
    assert.equal(midOverview.stats.sessions[0]?.virtualSessionId, 'sess-inflight-live');
    assert.equal(midOverview.stats.sessions[0]?.inFlight, 1);
    assert.equal(midOverview.stats.sessions[0]?.lastModel, 'gpt-5.3-codex');
    assert.ok(sseRes.bodyText().includes('event: state'));

    // Release upstream SSE stream and verify inFlight returns to 0
    releaseStream();
    const completedRes = await inFlightPromise;
    assert.equal(completedRes.status, 200);

    const endOverviewRes = await dispatchRequest(server, {
      method: 'GET',
      url: '/api/admin/overview',
    });
    const endOverview = JSON.parse(endOverviewRes.body) as {
      stats: {
        totals: { inFlight: number; turns: number };
        sessions: Array<{ inFlight: number; turnCount: number }>;
      };
    };
    assert.equal(endOverview.stats.totals.inFlight, 0);
    assert.equal(endOverview.stats.totals.turns, 1);
    assert.equal(endOverview.stats.sessions[0]?.inFlight, 0);
    assert.equal(endOverview.stats.sessions[0]?.turnCount, 1);

    sseReq.emit('close');
  });

  it('fetches available models via POST /api/admin/models across OpenAI and catalog formats with unsaved form overrides', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    let mode: 'openai' | 'catalog' = 'openai';
    const calls = mockUpstreamFetch(() => {
      if (mode === 'openai') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'gpt-5.3-codex', object: 'model' },
              { id: 'gpt-5', object: 'model' },
              { id: 'gpt-5.3-codex', object: 'model' }, // duplicate
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          models: [{ slug: 'gpt-5.2-codex' }, { id: 'o3' }, 'o4-mini'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://saved-relay.example.com/v1',
      upstreamApiKey: 'sk-saved-key',
      backupDir,
    });
    const server = createProxyServer(config, { codexDir, settingsPath });

    // 1. OpenAI { data: [{ id }] } format using unsaved form overrides
    const res1 = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/models',
      headers: { 'content-type': 'application/json' },
      body: {
        upstreamBaseUrl: 'https://unsaved-relay.example.com/v1/',
        upstreamApiKey: 'sk-unsaved-form-key',
      },
    });
    assert.equal(res1.status, 200);
    const body1 = JSON.parse(res1.body) as {
      ok: boolean;
      models: string[];
      count: number;
      sourceUrl: string;
    };
    assert.equal(body1.ok, true);
    assert.deepEqual(body1.models, ['gpt-5.3-codex', 'gpt-5']);
    assert.equal(body1.count, 2);
    assert.equal(body1.sourceUrl, 'https://unsaved-relay.example.com/v1/models');
    assert.equal(calls[0]?.url, 'https://unsaved-relay.example.com/v1/models');
    assert.equal(calls[0]?.headers['authorization'], 'Bearer sk-unsaved-form-key');

    // 2. Catalog { models: [{ slug }, { id }, "..."] } format falling back to saved config
    mode = 'catalog';
    const res2 = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/models',
      headers: { 'content-type': 'application/json' },
      body: {},
    });
    assert.equal(res2.status, 200);
    const body2 = JSON.parse(res2.body) as {
      ok: boolean;
      models: string[];
      count: number;
      sourceUrl: string;
    };
    assert.deepEqual(body2.models, ['gpt-5.2-codex', 'o3', 'o4-mini']);
    assert.equal(body2.count, 3);
    assert.equal(body2.sourceUrl, 'https://saved-relay.example.com/v1/models');
    assert.equal(calls[1]?.headers['authorization'], 'Bearer sk-saved-key');
  });

  it('maps upstream 404 and 401 on POST /api/admin/models to friendly 502 error codes', async () => {
    const { codexDir, backupDir, settingsPath } = await makeTempPaths();
    let statusToReturn = 404;
    mockUpstreamFetch(() =>
      new Response(JSON.stringify({ error: { message: 'Fail' } }), {
        status: statusToReturn,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const config = loadConfig({
      port: 8787,
      upstreamBaseUrl: 'https://relay.example.com/v1',
      backupDir,
    });
    const server = createProxyServer(config, { codexDir, settingsPath });

    // Upstream 404 -> models_endpoint_unsupported
    const res404 = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/models',
      headers: { 'content-type': 'application/json' },
      body: {},
    });
    assert.equal(res404.status, 502);
    const err404 = JSON.parse(res404.body) as {
      error: { code: string; message: string; upstreamStatus: number };
    };
    assert.equal(err404.error.code, 'models_endpoint_unsupported');
    assert.equal(err404.error.upstreamStatus, 404);

    // Upstream 401 -> upstream_auth_failed
    statusToReturn = 401;
    const res401 = await dispatchRequest(server, {
      method: 'POST',
      url: '/api/admin/models',
      headers: { 'content-type': 'application/json' },
      body: {},
    });
    assert.equal(res401.status, 502);
    const err401 = JSON.parse(res401.body) as {
      error: { code: string; message: string; upstreamStatus: number };
    };
    assert.equal(err401.error.code, 'upstream_auth_failed');
    assert.equal(err401.error.upstreamStatus, 401);
  });
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { loadConfig } from '../dist/config.js';
import { createProxyServer } from '../dist/server.js';
import { SessionStore } from '../dist/session-store.js';
import {
  isTurnLimitExceededEvent,
  isTurnLimitExceededPayload,
  parseSseBuffer,
  serializeSseEvent,
} from '../dist/sse.js';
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
    this.chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) {
      this.write(chunk);
    }
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }

  bodyText(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function makeSseStream(responseId: string, text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chunks = [
    `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: responseId, status: 'in_progress' } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant' } })}\n\n`,
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: responseId, status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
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
    rawBody?: Buffer;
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

  if (opts.rawBody !== undefined) {
    reqStream.end(opts.rawBody);
  } else if (opts.body !== undefined) {
    reqStream.end(JSON.stringify(opts.body));
  } else {
    reqStream.end();
  }

  await finished;
  return { status: res.statusCode, headers: res.headers, body: res.bodyText() };
}

describe('sse utilities', () => {
  it('parses and serializes SSE events cleanly', () => {
    const raw =
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n' +
      'event: error\ndata: {"type":"error","error":{"code":"session_turn_limit_exceeded"}}\n\n';
    const { events, rest } = parseSseBuffer(raw);
    assert.equal(rest, '');
    assert.equal(events.length, 2);
    assert.equal(events[0]?.event, 'response.created');
    assert.equal(isTurnLimitExceededEvent(events[1]!), true);
    assert.equal(isTurnLimitExceededPayload({ code: 'session_turn_limit_exceeded' }), true);
    assert.equal(serializeSseEvent(events[0]!), 'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n');
  });
});

describe('codex-compress proxy server', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockUpstreamFetch(
    handler: (
      call: RecordedFetchCall,
      allCalls: RecordedFetchCall[],
    ) => Response | Promise<Response>,
  ): RecordedFetchCall[] {
    const calls: RecordedFetchCall[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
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
      return handler(call, calls);
    }) as typeof fetch;
    return calls;
  }

  it('passes through normal /v1/responses SSE streams', async () => {
    mockUpstreamFetch(
      () =>
        new Response(makeSseStream('resp_normal_1', 'Hello from upstream'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        }),
    );

    const server = createProxyServer(
      loadConfig({ port: 0, upstreamBaseUrl: 'https://relay.example.com/v1', turnLimit: 90 }),
    );

    const res = await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'sess-normal' },
      body: {
        model: 'gpt-5',
        stream: true,
        prompt_cache_key: 'cache-normal',
        input: [{ role: 'user', content: 'hi' }],
      },
    });

    assert.equal(res.status, 200);
    const { events } = parseSseBuffer(res.body);
    assert.equal(events.length, 4);
    assert.equal(events[0]?.event, 'response.created');
    assert.equal(events[3]?.event, 'response.completed');
  });

  it('performs proactive rollover at turnLimit and rotates session-id & prompt_cache_key', async () => {
    let idx = 0;
    const calls = mockUpstreamFetch((call) => {
      idx += 1;
      if (call.body.stream === false) {
        return new Response(
          JSON.stringify({
            id: 'resp_summary',
            status: 'completed',
            output_text: '<session_summary>User discussed architecture.</session_summary>',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(makeSseStream(`resp_${idx}`, `turn_${idx}`), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const server = createProxyServer(
      loadConfig({
        port: 0,
        upstreamBaseUrl: 'https://relay.example.com/v1',
        turnLimit: 2,
        keepRecentTurns: 1,
      }),
    );

    const history: Array<Record<string, unknown>> = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      history.push({ role: 'user', content: `user turn ${turn}` });
      const res = await dispatchRequest(server, {
        method: 'POST',
        url: '/v1/responses',
        headers: { 'content-type': 'application/json', 'session-id': 'client-sess-1' },
        body: {
          model: 'gpt-5',
          stream: true,
          prompt_cache_key: 'client-cache-1',
          input: history,
        },
      });
      assert.equal(res.status, 200);
      const { events } = parseSseBuffer(res.body);
      assert.equal(events.at(-1)?.event, 'response.completed');
      history.push({ role: 'assistant', content: `assistant turn ${turn}` });
    }

    const streamingCalls = calls.filter((c) => c.body.stream !== false);
    assert.equal(streamingCalls.length, 3);
    assert.notEqual(
      streamingCalls[0]?.headers['session-id'],
      streamingCalls[2]?.headers['session-id'],
      'session-id should rotate on rollover',
    );
    assert.notEqual(
      streamingCalls[0]?.body.prompt_cache_key,
      streamingCalls[2]?.body.prompt_cache_key,
      'prompt_cache_key should rotate on rollover',
    );
  });

  it('performs reactive rollover on HTTP 400 session_turn_limit_exceeded', async () => {
    let failedOnce = false;
    mockUpstreamFetch((call) => {
      if (call.body.stream === false) {
        return new Response(
          JSON.stringify({
            id: 'resp_sum_400',
            output_text: '<session_summary>Summarized after 400</session_summary>',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (!failedOnce) {
        failedOnce = true;
        return new Response(
          JSON.stringify({ code: 'session_turn_limit_exceeded', message: 'Turn limit reached' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(makeSseStream('resp_recovered_400', 'Recovered seamlessly'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const server = createProxyServer(
      loadConfig({
        port: 0,
        upstreamBaseUrl: 'https://relay.example.com/v1',
        turnLimit: 90,
        keepRecentTurns: 1,
      }),
    );

    const res = await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'client-sess-400' },
      body: {
        model: 'gpt-5',
        stream: true,
        prompt_cache_key: 'client-cache-400',
        input: [
          { role: 'user', content: 'old question' },
          { role: 'assistant', content: 'old answer' },
          { role: 'user', content: 'new question' },
        ],
      },
    });

    assert.equal(res.status, 200);
    const { events } = parseSseBuffer(res.body);
    assert.equal(events[0]?.event, 'response.created');
    assert.equal(events.at(-1)?.event, 'response.completed');
  });

  it('performs reactive rollover on SSE prologue session_turn_limit_exceeded error', async () => {
    let failedOnce = false;
    mockUpstreamFetch((call) => {
      if (call.body.stream === false) {
        return new Response(
          JSON.stringify({
            id: 'resp_sum_sse',
            output_text: '<session_summary>Summarized after SSE error</session_summary>',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (!failedOnce) {
        failedOnce = true;
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_dead', status: 'in_progress' } })}\n\n`,
              ),
            );
            controller.enqueue(
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({ type: 'error', error: { code: 'session_turn_limit_exceeded', message: 'Turn limit exceeded' } })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      return new Response(makeSseStream('resp_recovered_sse', 'Recovered from SSE error'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const server = createProxyServer(
      loadConfig({
        port: 0,
        upstreamBaseUrl: 'https://relay.example.com/v1',
        turnLimit: 90,
        keepRecentTurns: 1,
      }),
    );

    const res = await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json', 'session-id': 'client-sess-sse' },
      body: {
        model: 'gpt-5',
        stream: true,
        prompt_cache_key: 'client-cache-sse',
        input: [{ role: 'user', content: 'hello' }],
      },
    });

    assert.equal(res.status, 200);
    const { events } = parseSseBuffer(res.body);
    assert.equal(events.filter((e) => e.event === 'response.created').length, 1);
    assert.equal(events.filter((e) => e.event === 'error').length, 0);
    assert.equal(events.at(-1)?.event, 'response.completed');
  });

  it('supports multiple consecutive rollovers (epoch 0 -> 1 -> 2) with bounded input', async () => {
    let idx = 0;
    const calls = mockUpstreamFetch((call) => {
      idx += 1;
      if (call.body.stream === false) {
        return new Response(
          JSON.stringify({
            id: `resp_summary_${idx}`,
            status: 'completed',
            output_text: `<session_summary>Summary #${idx}</session_summary>`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(makeSseStream(`resp_${idx}`, `turn_${idx}`), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const server = createProxyServer(
      loadConfig({
        port: 0,
        upstreamBaseUrl: 'https://relay.example.com/v1',
        turnLimit: 2,
        keepRecentTurns: 1,
      }),
    );

    const history: Array<Record<string, unknown>> = [];
    for (let turn = 1; turn <= 5; turn += 1) {
      history.push({ role: 'user', content: `user turn ${turn}` });
      const res = await dispatchRequest(server, {
        method: 'POST',
        url: '/v1/responses',
        headers: { 'content-type': 'application/json', 'session-id': 'client-sess-multi' },
        body: {
          model: 'gpt-5',
          stream: true,
          prompt_cache_key: 'client-cache-multi',
          input: history,
        },
      });
      assert.equal(res.status, 200);
      const { events } = parseSseBuffer(res.body);
      assert.equal(events.at(-1)?.event, 'response.completed');
      history.push({ role: 'assistant', content: `assistant turn ${turn}` });
    }

    const streamingCalls = calls.filter((c) => c.body.stream !== false);
    assert.equal(streamingCalls.length, 5);
    const epoch0Sess = streamingCalls[0]?.headers['session-id'];
    const epoch1Sess = streamingCalls[2]?.headers['session-id'];
    const epoch2Sess = streamingCalls[4]?.headers['session-id'];
    assert.ok(epoch0Sess && epoch1Sess && epoch2Sess);
    assert.notEqual(epoch0Sess, epoch1Sess);
    assert.notEqual(epoch1Sess, epoch2Sess);
    assert.notEqual(epoch0Sess, epoch2Sess);

    const lastInput = streamingCalls[4]?.body.input as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(lastInput));
    assert.ok(lastInput.length < history.length, '2nd rollover input should remain compressed');
  });

  it('decompresses Content-Encoding: zstd POST /v1/responses requests, strips content-encoding & placeholder bearer token upstream, and tracks session', async () => {
    const calls = mockUpstreamFetch(
      () =>
        new Response(makeSseStream('resp_zstd_1', 'Decoded zstd!'), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        }),
    );

    const sessionStore = new SessionStore();
    const stats = new StatsCollector();
    const server = createProxyServer(
      loadConfig({ port: 0, upstreamBaseUrl: 'https://relay.example.com/v1' }),
      { sessionStore, stats },
    );

    const compressedPayload = zlib.zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          model: 'gpt-5.3-codex',
          stream: true,
          prompt_cache_key: 'cache-zstd-1',
          input: [{ role: 'user', content: 'hello via zstd' }],
        }),
        'utf8',
      ),
    );

    const res = await dispatchRequest(server, {
      method: 'POST',
      url: '/v1/responses',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'zstd',
        authorization: 'Bearer codex-compress-local',
        'session-id': 'sess-zstd-1',
      },
      rawBody: compressedPayload,
    });

    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.headers['content-encoding'], undefined);
    assert.equal(calls[0]?.headers['authorization'], undefined);
    assert.deepEqual(calls[0]?.body.input, [{ role: 'user', content: 'hello via zstd' }]);

    const snapshot = stats.getSnapshot(sessionStore.listSessions());
    assert.equal(snapshot.sessions.length, 1);
    assert.equal(snapshot.sessions[0]?.virtualSessionId, 'sess-zstd-1');
    assert.equal(snapshot.sessions[0]?.turnCount, 1);
  });

  it('returns synthetic model list on GET /v1/models when /v1/responses-only upstream returns 404', async () => {
    mockUpstreamFetch(
      () => new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 }),
    );

    const server = createProxyServer(
      loadConfig({
        port: 0,
        upstreamBaseUrl: 'https://relay.example.com/v1',
        upstreamModel: 'custom-codex-model',
      }),
    );

    const res = await dispatchRequest(server, {
      method: 'GET',
      url: '/v1/models',
    });

    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body) as {
      object: string;
      data: Array<{ id: string; object: string }>;
    };
    assert.equal(parsed.object, 'list');
    assert.ok(parsed.data.some((m) => m.id === 'custom-codex-model'));
  });

  it('rejects WebSocket upgrade requests with 426', () => {
    const server = createProxyServer(
      loadConfig({ port: 0, upstreamBaseUrl: 'https://relay.example.com/v1' }),
    );
    const chunks: Buffer[] = [];
    let destroyed = false;
    const fakeSocket = {
      write(data: string | Buffer) {
        chunks.push(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
        return true;
      },
      destroy() {
        destroyed = true;
      },
    };

    server.emit('upgrade', {} as http.IncomingMessage, fakeSocket, Buffer.alloc(0));
    const rawResponse = Buffer.concat(chunks).toString('utf8');
    assert.ok(rawResponse.startsWith('HTTP/1.1 426 Upgrade Required'));
    assert.ok(rawResponse.includes('websockets_not_supported'));
    assert.equal(destroyed, true);
  });
});

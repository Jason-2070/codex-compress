import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import { tryHandleAdminRoute } from './admin-api.js';
import { compressAndPrepareRollover } from './compressor.js';
import { extractSessionKey, normalizeInput, SessionStore } from './session-store.js';
import { isTurnLimitExceededPayload, streamSseWithPrologueHoldback } from './sse.js';
import { extractUsageFromResponsePayload, StatsCollector } from './stats.js';
import type {
  ProxyConfig,
  ResponseInputItem,
  ResponsesApiRequest,
  RolloverResult,
  SessionState,
} from './types.js';

export interface ProxyServerDeps {
  sessionStore?: SessionStore;
  stats?: StatsCollector;
  codexDir?: string;
  settingsPath?: string;
}

export interface RunningProxyServer {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const PLACEHOLDER_BEARER_HEADER = 'bearer codex-compress-local';

const RESPONSES_PATHS = new Set([
  '/v1/responses',
  '/responses',
  '/backend-api/codex/responses',
  '/v1/codex/responses',
]);

const MODELS_PATHS = new Set([
  '/v1/models',
  '/models',
  '/backend-api/codex/models',
]);

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Decompresses an HTTP request body when `Content-Encoding` specifies
 * `zstd` (Codex v0.177+ default), `gzip`/`x-gzip`, `deflate`, or `br`.
 * Applies encodings in reverse order when comma-separated per RFC 9110.
 */
export function decompressRequestBody(
  rawBuf: Buffer,
  contentEncodingHeader: string | string[] | undefined,
): Buffer {
  if (!contentEncodingHeader || rawBuf.length === 0) return rawBuf;
  const rawHeader = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader.join(',')
    : contentEncodingHeader;

  const encodings = rawHeader
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0 && e !== 'identity');

  if (encodings.length === 0) return rawBuf;

  let buf = rawBuf;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    const enc = encodings[i];
    if (enc === 'zstd') {
      buf = zlib.zstdDecompressSync(buf);
    } else if (enc === 'gzip' || enc === 'x-gzip') {
      buf = zlib.gunzipSync(buf);
    } else if (enc === 'deflate') {
      buf = zlib.inflateSync(buf);
    } else if (enc === 'br') {
      buf = zlib.brotliDecompressSync(buf);
    } else {
      throw new Error(`Unsupported Content-Encoding: ${enc}`);
    }
  }
  return buf;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function resolveAuthHeader(req: IncomingMessage, config: ProxyConfig): string | undefined {
  if (config.upstreamApiKey) {
    return `Bearer ${config.upstreamApiKey}`;
  }
  const incoming =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : undefined;
  if (!incoming || incoming.toLowerCase() === PLACEHOLDER_BEARER_HEADER) {
    return undefined;
  }
  return incoming;
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  config: ProxyConfig,
  session?: SessionState,
  opts?: { omitContentEncoding?: boolean },
): Record<string, string> {
  const headers: Record<string, string> = {};

  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (opts?.omitContentEncoding && lower === 'content-encoding') continue;
    if (value === undefined) continue;
    headers[lower] = Array.isArray(value) ? value.join(', ') : value;
  }

  const auth = resolveAuthHeader(req, config);
  if (auth) {
    headers['authorization'] = auth;
  } else {
    delete headers['authorization'];
  }

  if (session) {
    // Rotate both hyphenated (modern Codex) and underscored (legacy) session headers
    headers['session-id'] = session.upstreamSessionId;
    headers['thread-id'] = session.upstreamSessionId;
    if ('session_id' in headers) {
      headers['session_id'] = session.upstreamSessionId;
    }
    if ('conversation_id' in headers) {
      headers['conversation_id'] = session.upstreamSessionId;
    }
  }

  return headers;
}

function buildUpstreamPayload(
  originalBody: ResponsesApiRequest,
  session: SessionState,
  inputItems: ResponseInputItem[],
  effectiveModel: string,
): ResponsesApiRequest {
  const payload: ResponsesApiRequest = {
    ...originalBody,
    model: effectiveModel,
    input: inputItems,
    prompt_cache_key: session.upstreamCacheKey,
  };

  // After a rollover, never send a stale previous_response_id to the fresh upstream session
  if (session.epoch > 0 && 'previous_response_id' in payload) {
    delete payload.previous_response_id;
  }

  return payload;
}

function upstreamUrlFor(config: ProxyConfig, reqUrl: string): string {
  const normalizedPath = reqUrl.startsWith('/v1') ? reqUrl.slice(3) : reqUrl;
  return `${config.upstreamBaseUrl}${normalizedPath.startsWith('/') ? '' : '/'}${normalizedPath}`;
}

function extractErrorCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.code === 'string') return rec.code;
  if (rec.error && typeof rec.error === 'object' && !Array.isArray(rec.error)) {
    const errRec = rec.error as Record<string, unknown>;
    if (typeof errRec.code === 'string') return errRec.code;
  }
  return undefined;
}

function makeSyntheticModelEntry(id: string): Record<string, unknown> {
  return {
    id,
    object: 'model',
    created: 1700000000,
    owned_by: 'codex-compress',
  };
}

async function handleModelsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: ProxyConfig,
): Promise<void> {
  const fallbackModelId = config.upstreamModel || 'gpt-5.3-codex';

  try {
    const headers = buildUpstreamHeaders(req, config, undefined, { omitContentEncoding: true });
    const upstreamRes = await fetch(`${config.upstreamBaseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(Math.min(config.requestTimeoutMs, 8000)),
    });

    if (upstreamRes.ok) {
      const text = await upstreamRes.text();
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.data)) {
          const data = [...(obj.data as Array<Record<string, unknown>>)];
          if (
            config.upstreamModel &&
            !data.some((item) => item && typeof item === 'object' && item.id === config.upstreamModel)
          ) {
            data.unshift(makeSyntheticModelEntry(config.upstreamModel));
          }
          sendJson(res, 200, { ...obj, data });
          return;
        }
      }
    }
  } catch {
    // Fall back to synthetic model list when /v1/responses-only relays 404 or error on /models
  }

  sendJson(res, 200, {
    object: 'list',
    data: [makeSyntheticModelEntry(fallbackModelId)],
  });
}

async function handlePassthrough(
  req: IncomingMessage,
  res: ServerResponse,
  config: ProxyConfig,
): Promise<void> {
  const method = req.method ?? 'GET';
  const rawBody =
    method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(req);
  const headers = buildUpstreamHeaders(req, config);
  const url = upstreamUrlFor(config, req.url ?? '/');

  const upstreamRes = await fetch(url, {
    method,
    headers,
    ...(rawBody && rawBody.length > 0 ? { body: new Uint8Array(rawBody) } : {}),
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });

  const outHeaders: Record<string, string> = {};
  upstreamRes.headers.forEach((v, k) => {
    if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
      outHeaders[k] = v;
    }
  });

  res.writeHead(upstreamRes.status, outHeaders);
  const buf = Buffer.from(await upstreamRes.arrayBuffer());
  res.end(buf);
}

async function handleResponsesRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: ProxyConfig,
  sessionStore: SessionStore,
  stats: StatsCollector,
): Promise<void> {
  const rawBuf = await readRequestBody(req);

  let decodedBuf: Buffer;
  try {
    decodedBuf = decompressRequestBody(rawBuf, req.headers['content-encoding']);
  } catch (err) {
    stats.recordError({
      code: 'invalid_encoding',
      message:
        err instanceof Error
          ? `Failed to decompress request body: ${err.message}`
          : 'Failed to decompress request body',
    });
    sendJson(res, 400, {
      error: { message: 'Failed to decompress request body', code: 'invalid_encoding' },
    });
    return;
  }

  let body: ResponsesApiRequest;
  try {
    body = JSON.parse(decodedBuf.toString('utf8')) as ResponsesApiRequest;
  } catch {
    stats.recordError({
      code: 'invalid_json',
      message: 'Invalid JSON request body on /v1/responses',
    });
    sendJson(res, 400, {
      error: { message: 'Invalid JSON request body', code: 'invalid_json' },
    });
    return;
  }

  const startTime = Date.now();
  const session = sessionStore.getOrCreate(extractSessionKey(req.headers, body));
  const authHeader = resolveAuthHeader(req, config);
  const rawClientInput = normalizeInput(body.input);
  const initialEffectiveModel = config.upstreamModel || body.model;
  const endReq = stats.recordRequestStart(session, initialEffectiveModel);

  const runRollover = async (
    activeInput: ResponseInputItem[],
    reason: RolloverResult['reason'],
  ): Promise<ResponseInputItem[]> => {
    const effectiveModel = config.upstreamModel || body.model;
    const { result, compressedInput } = await compressAndPrepareRollover({
      session,
      request: { ...body, model: effectiveModel, input: activeInput },
      rawClientInput,
      config,
      authHeader,
      reason,
    });
    stats.recordRollover(session, result);
    return compressedInput;
  };

  try {
    await sessionStore.withSessionLock(session, async () => {
      let activeInput = sessionStore.reconcileInput(session, body.input).items;

      // Manual force rollover (from Web UI) or proactive rollover at turnLimit
      if (session.forceRolloverNext || session.turnCount >= config.turnLimit) {
        const wasManual = Boolean(session.forceRolloverNext);
        session.forceRolloverNext = false;
        activeInput = await runRollover(
          activeInput,
          wasManual ? 'manual_force' : 'turn_limit_reached',
        );
      }

      const maxRolloverRetries = 1;
      let retries = 0;

      while (true) {
        const effectiveModel = config.upstreamModel || body.model;
        const upstreamPayload = buildUpstreamPayload(body, session, activeInput, effectiveModel);
        const upstreamHeaders = buildUpstreamHeaders(req, config, session, {
          omitContentEncoding: true,
        });
        delete upstreamHeaders['content-encoding'];
        upstreamHeaders['content-type'] = 'application/json';

        const upstreamRes = await fetch(`${config.upstreamBaseUrl}/responses`, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(upstreamPayload),
          signal: AbortSignal.timeout(config.requestTimeoutMs),
        });

        const contentType = upstreamRes.headers.get('content-type') ?? '';

        if (!upstreamRes.ok) {
          const errText = await upstreamRes.text();
          let parsedErr: unknown = null;
          try {
            parsedErr = JSON.parse(errText);
          } catch {
            parsedErr = null;
          }

          if (isTurnLimitExceededPayload(parsedErr)) {
            stats.recordError({
              sessionId: session.virtualSessionId,
              code: 'session_turn_limit_exceeded',
              message: 'Intercepted upstream HTTP session_turn_limit_exceeded',
              turnLimitIntercepted: true,
            });

            if (retries < maxRolloverRetries) {
              retries += 1;
              activeInput = await runRollover(activeInput, 'session_turn_limit_exceeded');
              continue;
            }
          } else {
            stats.recordError({
              sessionId: session.virtualSessionId,
              code: extractErrorCode(parsedErr) ?? `http_${upstreamRes.status}`,
              message: `Upstream returned HTTP ${upstreamRes.status}`,
            });
          }

          res.writeHead(upstreamRes.status, {
            'Content-Type': contentType || 'application/json; charset=utf-8',
          });
          res.end(errText);
          return;
        }

        // Streaming SSE response
        if (contentType.includes('text/event-stream') && upstreamRes.body) {
          const sseResult = await streamSseWithPrologueHoldback(
            upstreamRes.body,
            upstreamRes.headers,
            res,
          );

          if (sseResult.status === 'rollover_needed') {
            stats.recordError({
              sessionId: session.virtualSessionId,
              code: 'session_turn_limit_exceeded',
              message: 'Intercepted upstream SSE prologue session_turn_limit_exceeded',
              turnLimitIntercepted: true,
            });

            if (retries < maxRolloverRetries) {
              retries += 1;
              activeInput = await runRollover(activeInput, 'session_turn_limit_exceeded');
              continue;
            }

            sendJson(res, 502, {
              error: {
                message:
                  'Upstream returned session_turn_limit_exceeded even after session rollover.',
                code: 'session_turn_limit_exceeded',
              },
            });
            return;
          }

          const usage = extractUsageFromResponsePayload(sseResult.completedResponse);
          const turnRec = sessionStore.recordTurnIfNotDuplicate(session, {
            ...body,
            model: effectiveModel,
          });
          stats.recordTurnSuccess(session, {
            latencyMs: Date.now() - startTime,
            duplicate: turnRec.isDuplicate,
            model: effectiveModel,
            usage,
          });
          return;
        }

        // Non-streaming JSON response
        const respText = await upstreamRes.text();
        let parsedBody: unknown = null;
        try {
          parsedBody = JSON.parse(respText);
        } catch {
          parsedBody = null;
        }

        if (isTurnLimitExceededPayload(parsedBody)) {
          stats.recordError({
            sessionId: session.virtualSessionId,
            code: 'session_turn_limit_exceeded',
            message: 'Intercepted upstream JSON session_turn_limit_exceeded',
            turnLimitIntercepted: true,
          });

          if (retries < maxRolloverRetries) {
            retries += 1;
            activeInput = await runRollover(activeInput, 'session_turn_limit_exceeded');
            continue;
          }
        }

        const usage = extractUsageFromResponsePayload(parsedBody);
        const turnRec = sessionStore.recordTurnIfNotDuplicate(session, {
          ...body,
          model: effectiveModel,
        });
        stats.recordTurnSuccess(session, {
          latencyMs: Date.now() - startTime,
          duplicate: turnRec.isDuplicate,
          model: effectiveModel,
          usage,
        });
        res.writeHead(upstreamRes.status, {
          'Content-Type': contentType || 'application/json; charset=utf-8',
        });
        res.end(respText);
        return;
      }
    });
  } catch (err) {
    stats.recordError({
      sessionId: session.virtualSessionId,
      code: 'proxy_error',
      message: err instanceof Error ? err.message : 'Upstream proxy error',
    });
    throw err;
  } finally {
    endReq();
  }
}

export function createProxyServer(
  config: ProxyConfig,
  deps: ProxyServerDeps = {},
): http.Server {
  const sessionStore = deps.sessionStore ?? new SessionStore();
  const stats = deps.stats ?? new StatsCollector();

  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    const cleanPath = urlPath.replace(/\/+$/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    const getActualPort = () => {
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : config.port;
    };

    const run = async () => {
      const handledByAdmin = await tryHandleAdminRoute(req, res, {
        config,
        sessionStore,
        stats,
        ...(deps.codexDir ? { codexDir: deps.codexDir } : {}),
        ...(deps.settingsPath ? { settingsPath: deps.settingsPath } : {}),
        getActualPort,
      });
      if (handledByAdmin) return;

      if (method === 'GET' && cleanPath === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && RESPONSES_PATHS.has(cleanPath)) {
        await handleResponsesRequest(req, res, config, sessionStore, stats);
        return;
      }

      if (method === 'GET' && MODELS_PATHS.has(cleanPath)) {
        await handleModelsRequest(req, res, config);
        return;
      }

      if (cleanPath.startsWith('/v1/')) {
        await handlePassthrough(req, res, config);
        return;
      }

      sendJson(res, 404, {
        error: { message: `Unsupported route: ${method} ${cleanPath}`, code: 'not_found' },
      });
    };

    run().catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            message: err instanceof Error ? err.message : 'Upstream proxy error',
            code: 'proxy_error',
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  // Reject WebSocket Upgrade requests (Codex must use supports_websockets = false)
  server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
    stats.recordError({
      code: 'websockets_not_supported',
      message:
        'Rejected WebSocket upgrade (set supports_websockets = false and restart Codex)',
    });
    const body = JSON.stringify({
      error: {
        message:
          'WebSocket mode is not supported by codex-compress. Set supports_websockets = false in ~/.codex/config.toml.',
        code: 'websockets_not_supported',
      },
    });
    socket.write(
      `HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
  });

  return server;
}

export async function startServer(
  config: ProxyConfig,
  deps: ProxyServerDeps = {},
): Promise<RunningProxyServer> {
  const server = createProxyServer(config, deps);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  config.port = port;

  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

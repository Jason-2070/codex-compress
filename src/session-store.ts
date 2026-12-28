import crypto from 'node:crypto';
import type {
  ResponseInputItem,
  ResponsesApiRequest,
  SessionState,
} from './types.js';

export type HeaderMap = Record<string, string | string[] | undefined>;

const SESSION_HEADER_NAMES = [
  'session-id',
  'thread-id',
  'session_id',
  'conversation_id',
] as const;

function readHeader(headers: HeaderMap, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) {
      const first = value.find((v) => v.trim().length > 0);
      if (first) return first.trim();
    } else if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function extractTextFromItem(item: ResponseInputItem): string {
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.input_text === 'string') return rec.input_text;
        }
        return '';
      })
      .join('\n');
  }
  return '';
}

function extractFirstUserMessageText(input: string | ResponseInputItem[] | undefined): string {
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return '';
  for (const item of input) {
    if (item && (item.role === 'user' || (item.type === 'message' && item.role === 'user'))) {
      return extractTextFromItem(item);
    }
  }
  return '';
}

/**
 * Extracts a stable virtual session key from incoming request headers and body.
 * Priority:
 * 1. session-id / thread-id / session_id / conversation_id headers
 * 2. body.prompt_cache_key
 * 3. Fallback SHA-256 hash of (authPrefix + instructions + firstUserMessage)
 */
export function extractSessionKey(
  headers: HeaderMap,
  body: Partial<ResponsesApiRequest>,
): string {
  for (const headerName of SESSION_HEADER_NAMES) {
    const val = readHeader(headers, headerName);
    if (val) return val;
  }

  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim().length > 0) {
    return body.prompt_cache_key.trim();
  }

  const auth = readHeader(headers, 'authorization') ?? '';
  const authPrefix = auth.slice(0, 24);
  const instructions = typeof body.instructions === 'string' ? body.instructions : '';
  const firstUserMsg = extractFirstUserMessageText(body.input);

  const digest = sha256Hex(`${authPrefix}\0${instructions}\0${firstUserMsg}`).slice(0, 32);
  return `fallback-${digest}`;
}

/**
 * Normalizes Responses API `input` (string or item array) into a shallow-cloned item array.
 */
export function normalizeInput(
  input: string | ResponseInputItem[] | undefined,
): ResponseInputItem[] {
  if (typeof input === 'string') {
    return [{ type: 'message', role: 'user', content: input }];
  }
  if (Array.isArray(input)) {
    return input.slice();
  }
  return [];
}

/**
 * Computes a deterministic fingerprint for a single ResponseInputItem.
 */
export function fingerprintItem(item: ResponseInputItem): string {
  return sha256Hex(JSON.stringify(item));
}

/**
 * Serializes async operations per session using the session's mutex promise chain.
 */
export async function withSessionLock<T>(
  session: SessionState,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = session.mutex;
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  session.mutex = prev.then(
    () => next,
    () => next,
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface ReconcileResult {
  items: ResponseInputItem[];
  reanchored: boolean;
}

export interface TurnRecordResult {
  counted: boolean;
  isDuplicate: boolean;
  turnCount: number;
}

/**
 * Manages per-session state, turn counting with retry deduplication,
 * per-session async mutexes, and anchor-based input reconciliation.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionState>();
  private readonly anchorHashesMap = new Map<string, string[]>();
  private readonly lastTurnTimestampMap = new Map<string, number>();
  private readonly dedupWindowMs: number;

  constructor(options: { dedupWindowMs?: number } = {}) {
    this.dedupWindowMs = options.dedupWindowMs ?? 60_000;
  }

  get(sessionKey: string): SessionState | undefined {
    return this.sessions.get(sessionKey);
  }

  getOrCreate(
    sessionKey: string,
    initialIds?: { upstreamSessionId?: string; upstreamCacheKey?: string },
  ): SessionState {
    const existing = this.sessions.get(sessionKey);
    if (existing) {
      existing.updatedAt = Date.now();
      return existing;
    }

    const upstreamSessionId =
      initialIds?.upstreamSessionId && initialIds.upstreamSessionId.trim().length > 0
        ? initialIds.upstreamSessionId.trim()
        : crypto.randomUUID();
    const upstreamCacheKey =
      initialIds?.upstreamCacheKey && initialIds.upstreamCacheKey.trim().length > 0
        ? initialIds.upstreamCacheKey.trim()
        : crypto.randomUUID();

    const state: SessionState = {
      virtualSessionId: sessionKey,
      upstreamSessionId,
      upstreamCacheKey,
      epoch: 0,
      turnCount: 0,
      compressedPrefix: [],
      anchorInputCount: 0,
      history: [],
      responseMap: new Map(),
      updatedAt: Date.now(),
      mutex: Promise.resolve(),
      forceRolloverNext: false,
      totalTurns: 0,
      rolloverCount: 0,
      inFlight: 0,
    };

    this.sessions.set(sessionKey, state);
    return state;
  }

  /**
   * Returns all tracked sessions.
   */
  listSessions(): SessionState[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Alias for `get(id)` used by the admin control plane.
   */
  getSession(id: string): SessionState | undefined {
    return this.sessions.get(id);
  }

  /**
   * Alias for `delete(id)` used by the admin control plane.
   */
  deleteSession(id: string): boolean {
    return this.delete(id);
  }

  /**
   * Resets turn counter, compressed prefix, and anchor state for a session,
   * and rotates its upstream session ID and prompt_cache_key.
   */
  resetSession(id: string): SessionState | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;

    session.turnCount = 0;
    session.compressedPrefix = [];
    session.anchorInputCount = 0;
    session.anchorBoundaryFingerprint = undefined;
    session.forceRolloverNext = false;
    session.lastRequestHash = undefined;
    session.upstreamSessionId = crypto.randomUUID();
    session.upstreamCacheKey = crypto.randomUUID();
    session.updatedAt = Date.now();

    this.anchorHashesMap.delete(id);
    this.lastTurnTimestampMap.delete(id);
    return session;
  }

  /**
   * Marks a session so the next incoming request triggers compression & rollover immediately.
   */
  markForceRollover(id: string): SessionState | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    session.forceRolloverNext = true;
    session.updatedAt = Date.now();
    return session;
  }

  /**
   * Convenience wrapper that extracts the session key from headers/body
   * and returns the existing or newly created SessionState.
   */
  getOrCreateSession(
    headers: HeaderMap,
    body: Partial<ResponsesApiRequest>,
  ): SessionState {
    const key = extractSessionKey(headers, body);
    const headerSessionId =
      readHeader(headers, 'session-id') ??
      readHeader(headers, 'thread-id') ??
      readHeader(headers, 'session_id') ??
      readHeader(headers, 'conversation_id');
    const cacheKey =
      typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim().length > 0
        ? body.prompt_cache_key.trim()
        : undefined;
    return this.getOrCreate(key, {
      upstreamSessionId: headerSessionId,
      upstreamCacheKey: cacheKey,
    });
  }

  /**
   * Returns true if the request matches the last seen request hash within the dedup window.
   */
  isDuplicateRequest(
    session: SessionState,
    body: Partial<ResponsesApiRequest>,
    now = Date.now(),
  ): boolean {
    const reqHash = this.computeRequestHash(body);
    const lastTs = this.lastTurnTimestampMap.get(session.virtualSessionId) ?? 0;
    return session.lastRequestHash === reqHash && now - lastTs <= this.dedupWindowMs;
  }

  /**
   * Records a completed turn (and optional virtual -> upstream response ID mapping).
   */
  recordTurnCompleted(
    session: SessionState,
    inputItems: ResponseInputItem[],
    virtualRespId?: string,
    upstreamRespId?: string,
  ): void {
    session.history = inputItems.slice();
    session.updatedAt = Date.now();
    if (virtualRespId && upstreamRespId) {
      session.responseMap.set(virtualRespId, {
        upstreamResponseId: upstreamRespId,
        epoch: session.epoch,
        historyIndex: inputItems.length,
      });
    }
  }

  delete(sessionKey: string): boolean {
    this.anchorHashesMap.delete(sessionKey);
    this.lastTurnTimestampMap.delete(sessionKey);
    return this.sessions.delete(sessionKey);
  }

  size(): number {
    return this.sessions.size;
  }

  async withSessionLock<T>(
    session: SessionState,
    fn: () => Promise<T>,
  ): Promise<T> {
    return withSessionLock(session, fn);
  }

  /**
   * Computes a hash of the request payload used for retry/reconnect deduplication.
   */
  computeRequestHash(req: Partial<ResponsesApiRequest>): string {
    const items = normalizeInput(req.input);
    const tail = items.slice(-3);
    const payload = {
      model: req.model ?? '',
      instructions: req.instructions ?? '',
      previous_response_id: req.previous_response_id ?? '',
      inputLength: items.length,
      tail,
    };
    return sha256Hex(JSON.stringify(payload));
  }

  /**
   * Increments `session.turnCount` unless this request is an identical retry
   * (e.g., Codex `Reconnecting...` retry) within the deduplication window.
   */
  recordTurnIfNotDuplicate(
    session: SessionState,
    req: Partial<ResponsesApiRequest>,
    now = Date.now(),
  ): TurnRecordResult {
    const reqHash = this.computeRequestHash(req);
    const lastTs = this.lastTurnTimestampMap.get(session.virtualSessionId) ?? 0;
    const withinWindow = now - lastTs <= this.dedupWindowMs;

    if (session.lastRequestHash === reqHash && withinWindow) {
      session.updatedAt = now;
      return {
        counted: false,
        isDuplicate: true,
        turnCount: session.turnCount,
      };
    }

    session.lastRequestHash = reqHash;
    session.turnCount += 1;
    session.updatedAt = now;
    this.lastTurnTimestampMap.set(session.virtualSessionId, now);

    return {
      counted: true,
      isDuplicate: false,
      turnCount: session.turnCount,
    };
  }

  /**
   * Stores anchor metadata after a compression rollover so subsequent requests
   * can slice only the new delta items or detect Codex-native `/compact` shrinkage.
   */
  updateAnchorAfterRollover(
    session: SessionState,
    compressedPrefix: ResponseInputItem[],
    originalClientInput: ResponseInputItem[],
  ): void {
    session.compressedPrefix = compressedPrefix.slice();
    session.anchorInputCount = originalClientInput.length;

    if (originalClientInput.length > 0) {
      const tailSlice = originalClientInput.slice(-Math.min(3, originalClientInput.length));
      const hashes = tailSlice.map(fingerprintItem);
      this.anchorHashesMap.set(session.virtualSessionId, hashes);
      session.anchorBoundaryFingerprint = hashes[hashes.length - 1];
    } else {
      this.anchorHashesMap.delete(session.virtualSessionId);
      session.anchorBoundaryFingerprint = undefined;
    }
  }

  /**
   * Reconciles incoming client `input` against the session's `compressedPrefix` and anchor.
   * Detects Codex-native `/compact` or `model_auto_compact_token_limit` (input shrinkage,
   * `type: "compaction"` items, or missing boundary anchor) and re-anchors cleanly.
   */
  reconcileInput(
    session: SessionState,
    rawInput: string | ResponseInputItem[] | undefined,
  ): ReconcileResult {
    const clientItems = normalizeInput(rawInput);

    if (session.compressedPrefix.length === 0 || session.anchorInputCount === 0) {
      session.history = clientItems.slice();
      return { items: clientItems, reanchored: false };
    }

    const hasCompactionItem = clientItems.some((item) => item?.type === 'compaction');
    const shrunk = clientItems.length < session.anchorInputCount;

    if (hasCompactionItem || shrunk) {
      this.clearAnchor(session);
      session.history = clientItems.slice();
      return { items: clientItems, reanchored: true };
    }

    const expectedHashes = this.anchorHashesMap.get(session.virtualSessionId);
    const boundaryIdx = session.anchorInputCount - 1;
    const boundaryItem = clientItems[boundaryIdx];

    if (!boundaryItem) {
      this.clearAnchor(session);
      session.history = clientItems.slice();
      return { items: clientItems, reanchored: true };
    }

    const boundaryFp = fingerprintItem(boundaryItem);
    const matchesBoundary =
      session.anchorBoundaryFingerprint !== undefined &&
      boundaryFp === session.anchorBoundaryFingerprint;

    if (!matchesBoundary) {
      // Check if the anchor tail shifted earlier/later without a compaction item
      const relocatedEnd = this.findAnchorEndIndex(clientItems, expectedHashes);
      if (relocatedEnd !== -1) {
        const delta = clientItems.slice(relocatedEnd + 1);
        const composed = [...session.compressedPrefix, ...delta];
        session.anchorInputCount = relocatedEnd + 1;
        session.history = composed.slice();
        return { items: composed, reanchored: false };
      }

      this.clearAnchor(session);
      session.history = clientItems.slice();
      return { items: clientItems, reanchored: true };
    }

    const deltaItems = clientItems.slice(session.anchorInputCount);
    const composed = [...session.compressedPrefix, ...deltaItems];
    session.history = composed.slice();
    return { items: composed, reanchored: false };
  }

  private clearAnchor(session: SessionState): void {
    session.compressedPrefix = [];
    session.anchorInputCount = 0;
    session.anchorBoundaryFingerprint = undefined;
    this.anchorHashesMap.delete(session.virtualSessionId);
  }

  private findAnchorEndIndex(
    items: ResponseInputItem[],
    expectedHashes: string[] | undefined,
  ): number {
    if (!expectedHashes || expectedHashes.length === 0) return -1;
    const k = expectedHashes.length;
    if (items.length < k) return -1;

    const itemHashes = items.map(fingerprintItem);
    for (let end = k - 1; end < itemHashes.length; end += 1) {
      let allMatch = true;
      for (let offset = 0; offset < k; offset += 1) {
        if (itemHashes[end - k + 1 + offset] !== expectedHashes[offset]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return end;
    }
    return -1;
  }
}

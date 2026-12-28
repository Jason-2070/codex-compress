/**
 * Shared TypeScript contracts for codex-compress.
 *
 * Scope: OpenAI Responses API (/v1/responses) HTTP/SSE proxy with
 * 90-turn / session_turn_limit_exceeded auto-compression & seamless rollover,
 * plus zero-trace Codex config backup/restore.
 */

export interface ProxyConfig {
  /** Local HTTP server port (default: 8787) */
  port: number;
  /** Local bind host (default: 127.0.0.1) */
  host: string;
  /** Upstream API relay base URL, e.g. https://relay.example.com/v1 */
  upstreamBaseUrl: string;
  /** Upstream API key (optional if forwarded from incoming Authorization header) */
  upstreamApiKey?: string;
  /** Optional target model override applied to outgoing upstream requests */
  upstreamModel?: string;
  /** Proactive turn threshold before triggering compression & rollover (default: 90) */
  turnLimit: number;
  /** Number of recent complete turns to preserve verbatim during compression (default: 6) */
  keepRecentTurns: number;
  /** Whether to try upstream POST /responses/compact before LLM summarization (default: false) */
  enableRemoteCompact: boolean;
  /** Optional model override for internal LLM summarization calls */
  compactModel?: string;
  /** Directory to store ~/.codex/config.toml backups and manifests */
  backupDir: string;
  /** Request timeout in ms for upstream calls (default: 300000) */
  requestTimeoutMs: number;
}

/**
 * Canonical OpenAI Responses API input/output item shapes.
 * Unknown/extra fields are preserved via index signature so opaque fields
 * (e.g., reasoning.encrypted_content, compaction payloads) round-trip verbatim.
 */
export interface ResponseInputItem {
  type?: string;
  id?: string;
  role?: 'user' | 'assistant' | 'system' | 'developer' | string;
  content?: unknown;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
  summary?: unknown;
  encrypted_content?: string;
  status?: string;
  [key: string]: unknown;
}

export interface ResponsesApiRequest {
  model: string;
  input: string | ResponseInputItem[];
  instructions?: string;
  previous_response_id?: string;
  store?: boolean;
  stream?: boolean;
  prompt_cache_key?: string;
  include?: string[];
  tools?: unknown[];
  tool_choice?: unknown;
  reasoning?: unknown;
  [key: string]: unknown;
}

export interface SseEvent {
  /** SSE event name (e.g., "response.created", "error", or undefined if omitted) */
  event?: string;
  /** Raw SSE data string */
  data: string;
  /** Parsed JSON payload when data is valid JSON (null for "[DONE]" or non-JSON) */
  json?: Record<string, unknown> | null;
  /** Optional SSE id field */
  id?: string;
}

export interface ResponseMapping {
  upstreamResponseId: string;
  epoch: number;
  historyIndex: number;
}

export interface TokenUsageStats {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}

export interface SessionState {
  /** Stable client-facing session identifier */
  virtualSessionId: string;
  /** Current upstream session/thread ID (rotated on every rollover) */
  upstreamSessionId: string;
  /** Current upstream prompt_cache_key (rotated on every rollover) */
  upstreamCacheKey: string;
  /** Increments on each rollover */
  epoch: number;
  /** Completed/in-flight turn count in the current upstream epoch */
  turnCount: number;
  /** Compressed prefix items prepended after rollover */
  compressedPrefix: ResponseInputItem[];
  /** Number of client input items already covered by compressedPrefix */
  anchorInputCount: number;
  /** Fingerprint/ID of the boundary item at anchorInputCount to detect Codex-side /compact */
  anchorBoundaryFingerprint?: string;
  /** Canonical history of items seen in this session */
  history: ResponseInputItem[];
  /** Virtual response_id -> upstream response mapping */
  responseMap: Map<string, ResponseMapping>;
  /** Recent request deduplication keys (to avoid double-counting Codex retries) */
  lastRequestHash?: string;
  /** Epoch timestamp (ms) of last activity */
  updatedAt: number;
  /** Per-session async mutex promise tail to serialize rollovers */
  mutex: Promise<void>;
  /** When true, forces compression & rollover on the next incoming request */
  forceRolloverNext?: boolean;
  /** Cumulative completed turns across all epochs */
  totalTurns?: number;
  /** Cumulative number of rollovers performed on this session */
  rolloverCount?: number;
  /** Most recent rollover result */
  lastRollover?: RolloverResult;
  /** Last model name requested in this session */
  lastModel?: string;
  /** Cumulative token usage for this session */
  tokenUsage?: TokenUsageStats;
  /** Currently active in-flight request count for this session */
  inFlight?: number;
}

export type CompressionMethod = 'remote_compact' | 'llm_summary' | 'structural_prune';

export type RolloverReason =
  | 'turn_limit_reached'
  | 'session_turn_limit_exceeded'
  | 'manual_force';

export interface RolloverResult {
  /** Whether compression & rollover occurred */
  rolledOver: boolean;
  /** Method used to compress history */
  method: CompressionMethod;
  /** New upstream epoch after rollover */
  newEpoch: number;
  /** New upstream session/cache key */
  newUpstreamSessionId: string;
  newUpstreamCacheKey: string;
  /** Item count before and after compression */
  itemsBefore: number;
  itemsAfter: number;
  /** Reason rollover was triggered */
  reason: RolloverReason;
}

export interface AuditEvent {
  id: number;
  timestamp: string;
  type: 'request' | 'rollover' | 'error' | 'config' | 'codex';
  sessionId?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface SessionSummary {
  virtualSessionId: string;
  upstreamSessionId: string;
  upstreamCacheKey: string;
  epoch: number;
  turnCount: number;
  totalTurns: number;
  rolloverCount: number;
  forceRolloverNext: boolean;
  inFlight: number;
  lastModel: string | null;
  lastRollover: RolloverResult | null;
  tokenUsage: TokenUsageStats;
  updatedAt: number;
}

export interface StatsSnapshot {
  startedAt: string;
  uptimeMs: number;
  totals: {
    requests: number;
    inFlight: number;
    turns: number;
    deduplicatedRetries: number;
    rollovers: number;
    proactiveRollovers: number;
    reactiveRollovers: number;
    manualRollovers: number;
    itemsSaved: number;
    turnLimitIntercepted: number;
    upstreamErrors: number;
    avgLatencyMs: number;
    lastLatencyMs: number;
    tokenUsage: TokenUsageStats;
  };
  byMethod: Record<CompressionMethod, number>;
  sessions: SessionSummary[];
  recentEvents: AuditEvent[];
}

export interface SanitizedConfig {
  port: number;
  host: string;
  upstreamBaseUrl: string;
  hasUpstreamApiKey: boolean;
  maskedUpstreamApiKey: string | null;
  upstreamModel: string | null;
  turnLimit: number;
  keepRecentTurns: number;
  enableRemoteCompact: boolean;
  compactModel: string | null;
  backupDir: string;
  requestTimeoutMs: number;
}

export interface BackupFileEntry {
  /** Original absolute path (e.g., ~/.codex/config.toml) */
  originalPath: string;
  /** Path to backed-up copy inside backupDir, or null if file did not exist before */
  backupPath: string | null;
  /** Whether the file existed prior to proxy setup */
  existed: boolean;
  /** SHA-256 hex digest of original file content (null if did not exist) */
  sha256: string | null;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  providerId: string;
  proxyBaseUrl: string;
  entries: BackupFileEntry[];
  alignedThreadsCount?: number;
}

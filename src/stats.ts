import type {
  AuditEvent,
  CompressionMethod,
  RolloverResult,
  SessionState,
  SessionSummary,
  StatsSnapshot,
  TokenUsageStats,
} from './types.js';

const MAX_AUDIT_EVENTS = 100;

export function emptyTokenUsage(): TokenUsageStats {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  };
}

function toNonNegativeInt(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.trunc(val);
  }
  return null;
}

function addTokenUsage(target: TokenUsageStats, delta: TokenUsageStats): void {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens += delta.totalTokens;
  target.cachedTokens += delta.cachedTokens;
  target.reasoningTokens += delta.reasoningTokens;
}

/**
 * Extracts normalized token usage statistics from an OpenAI Responses API JSON payload
 * or SSE `response.completed` payload (`{ usage: ... }` or `{ response: { usage: ... } }`).
 */
export function extractUsageFromResponsePayload(payload: unknown): TokenUsageStats | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;

  let usageObj: Record<string, unknown> | null = null;
  if (root.usage && typeof root.usage === 'object') {
    usageObj = root.usage as Record<string, unknown>;
  } else if (root.response && typeof root.response === 'object') {
    const resp = root.response as Record<string, unknown>;
    if (resp.usage && typeof resp.usage === 'object') {
      usageObj = resp.usage as Record<string, unknown>;
    }
  }

  if (!usageObj) return null;

  const rawInput = toNonNegativeInt(usageObj.input_tokens ?? usageObj.inputTokens);
  const rawOutput = toNonNegativeInt(usageObj.output_tokens ?? usageObj.outputTokens);
  const rawTotal = toNonNegativeInt(usageObj.total_tokens ?? usageObj.totalTokens);

  if (rawInput === null && rawOutput === null && rawTotal === null) {
    return null;
  }

  const inputDetails =
    usageObj.input_tokens_details && typeof usageObj.input_tokens_details === 'object'
      ? (usageObj.input_tokens_details as Record<string, unknown>)
      : null;
  const outputDetails =
    usageObj.output_tokens_details && typeof usageObj.output_tokens_details === 'object'
      ? (usageObj.output_tokens_details as Record<string, unknown>)
      : null;

  const inputTokens = rawInput ?? 0;
  const outputTokens = rawOutput ?? 0;
  const totalTokens = rawTotal ?? inputTokens + outputTokens;
  const cachedTokens =
    toNonNegativeInt(inputDetails?.cached_tokens ?? usageObj.cachedTokens) ?? 0;
  const reasoningTokens =
    toNonNegativeInt(outputDetails?.reasoning_tokens ?? usageObj.reasoningTokens) ?? 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedTokens,
    reasoningTokens,
  };
}

/**
 * Collects live request, rollover, latency, token usage, and audit log telemetry
 * for the Web Control Panel and SSE event stream.
 */
export class StatsCollector {
  private startedAtMs = Date.now();
  private startedAtIso = new Date(this.startedAtMs).toISOString();

  private requests = 0;
  private inFlight = 0;
  private turns = 0;
  private deduplicatedRetries = 0;
  private rollovers = 0;
  private proactiveRollovers = 0;
  private reactiveRollovers = 0;
  private manualRollovers = 0;
  private itemsSaved = 0;
  private turnLimitIntercepted = 0;
  private upstreamErrors = 0;
  private latencySumMs = 0;
  private latencyCount = 0;
  private lastLatencyMs = 0;
  private tokenUsage: TokenUsageStats = emptyTokenUsage();
  private byMethod: Record<CompressionMethod, number> = {
    remote_compact: 0,
    llm_summary: 0,
    structural_prune: 0,
  };

  private nextEventId = 1;
  private events: AuditEvent[] = [];
  private readonly listeners = new Set<(event: AuditEvent) => void>();
  private readonly stateListeners = new Set<() => void>();

  private notifyStateChange(): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors so telemetry never disrupts proxy traffic
      }
    }
  }

  /**
   * Records the start of an incoming `/v1/responses` request and returns an idempotent disposer
   * that decrements global and per-session `inFlight` gauges when the request finishes.
   */
  recordRequestStart(session: SessionState, model?: string): () => void {
    this.requests += 1;
    this.inFlight += 1;
    session.inFlight = (session.inFlight ?? 0) + 1;
    if (model && model.trim().length > 0) {
      session.lastModel = model.trim();
    }
    session.updatedAt = Date.now();
    this.notifyStateChange();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      session.inFlight = Math.max(0, (session.inFlight ?? 1) - 1);
      this.notifyStateChange();
    };
  }

  /**
   * Records a successful `/v1/responses` completion (SSE or JSON).
   */
  recordTurnSuccess(
    session: SessionState,
    opts: {
      latencyMs: number;
      duplicate: boolean;
      model?: string;
      usage?: TokenUsageStats | null;
    },
  ): void {
    const safeLatency = Math.max(0, Math.round(opts.latencyMs));
    this.lastLatencyMs = safeLatency;
    this.latencySumMs += safeLatency;
    this.latencyCount += 1;

    if (opts.model && opts.model.trim().length > 0) {
      session.lastModel = opts.model.trim();
    }

    if (opts.duplicate) {
      this.deduplicatedRetries += 1;
    } else {
      this.turns += 1;
      session.totalTurns = (session.totalTurns ?? 0) + 1;
    }

    if (opts.usage) {
      addTokenUsage(this.tokenUsage, opts.usage);
      if (!session.tokenUsage) {
        session.tokenUsage = emptyTokenUsage();
      }
      addTokenUsage(session.tokenUsage, opts.usage);
    }

    session.updatedAt = Date.now();

    this.addEvent({
      type: 'request',
      sessionId: session.virtualSessionId,
      message: opts.duplicate
        ? `重试请求已去重 (epoch ${session.epoch}, turn ${session.turnCount}, ${safeLatency}ms)`
        : `完成对话轮次 #${session.turnCount} (epoch ${session.epoch}, ${safeLatency}ms)`,
      details: {
        epoch: session.epoch,
        turnCount: session.turnCount,
        latencyMs: safeLatency,
        duplicate: opts.duplicate,
        model: opts.model ?? session.lastModel ?? null,
        ...(opts.usage ? { usage: opts.usage } : {}),
      },
    });
  }

  /**
   * Records a session compression & upstream session rollover.
   */
  recordRollover(session: SessionState, result: RolloverResult): void {
    this.rollovers += 1;
    if (result.reason === 'turn_limit_reached') {
      this.proactiveRollovers += 1;
    } else if (result.reason === 'session_turn_limit_exceeded') {
      this.reactiveRollovers += 1;
    } else if (result.reason === 'manual_force') {
      this.manualRollovers += 1;
    }

    const saved = Math.max(0, result.itemsBefore - result.itemsAfter);
    this.itemsSaved += saved;
    this.byMethod[result.method] = (this.byMethod[result.method] ?? 0) + 1;

    session.rolloverCount = (session.rolloverCount ?? 0) + 1;
    session.lastRollover = result;
    session.updatedAt = Date.now();

    this.addEvent({
      type: 'rollover',
      sessionId: session.virtualSessionId,
      message: `会话自动压缩换新 -> Epoch ${result.newEpoch} (${result.method}, ${result.itemsBefore} -> ${result.itemsAfter} 条, 原因: ${result.reason})`,
      details: {
        method: result.method,
        reason: result.reason,
        newEpoch: result.newEpoch,
        itemsBefore: result.itemsBefore,
        itemsAfter: result.itemsAfter,
        itemsSaved: saved,
        newUpstreamSessionId: result.newUpstreamSessionId,
      },
    });
  }

  /**
   * Records an intercepted `session_turn_limit_exceeded` signal or an upstream error.
   */
  recordError(opts: {
    sessionId?: string;
    code?: string;
    message: string;
    turnLimitIntercepted?: boolean;
  }): void {
    if (opts.turnLimitIntercepted) {
      this.turnLimitIntercepted += 1;
    } else {
      this.upstreamErrors += 1;
    }

    this.addEvent({
      type: 'error',
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      message: opts.message,
      details: {
        ...(opts.code ? { code: opts.code } : {}),
        turnLimitIntercepted: Boolean(opts.turnLimitIntercepted),
      },
    });
  }

  /**
   * Appends an event to the 100-item ring buffer (newest first) and broadcasts to SSE subscribers.
   */
  addEvent(event: Omit<AuditEvent, 'id' | 'timestamp'>): AuditEvent {
    const fullEvent: AuditEvent = {
      id: this.nextEventId++,
      timestamp: new Date().toISOString(),
      ...event,
    };

    this.events.unshift(fullEvent);
    if (this.events.length > MAX_AUDIT_EVENTS) {
      this.events.length = MAX_AUDIT_EVENTS;
    }

    for (const listener of this.listeners) {
      try {
        listener(fullEvent);
      } catch {
        // Ignore subscriber errors so telemetry never disrupts proxy traffic
      }
    }

    return fullEvent;
  }

  /**
   * Builds a complete point-in-time telemetry snapshot for `/api/admin/overview`.
   */
  getSnapshot(sessions: SessionState[]): StatsSnapshot {
    const now = Date.now();
    const avgLatencyMs =
      this.latencyCount > 0 ? Math.round(this.latencySumMs / this.latencyCount) : 0;

    const summaries: SessionSummary[] = sessions
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => ({
        virtualSessionId: s.virtualSessionId,
        upstreamSessionId: s.upstreamSessionId,
        upstreamCacheKey: s.upstreamCacheKey,
        epoch: s.epoch,
        turnCount: s.turnCount,
        totalTurns: s.totalTurns ?? s.turnCount,
        rolloverCount: s.rolloverCount ?? s.epoch,
        forceRolloverNext: Boolean(s.forceRolloverNext),
        inFlight: s.inFlight ?? 0,
        lastModel: s.lastModel ?? null,
        lastRollover: s.lastRollover ?? null,
        tokenUsage: s.tokenUsage ? { ...s.tokenUsage } : emptyTokenUsage(),
        updatedAt: s.updatedAt,
      }));

    return {
      startedAt: this.startedAtIso,
      uptimeMs: Math.max(0, now - this.startedAtMs),
      totals: {
        requests: this.requests,
        inFlight: this.inFlight,
        turns: this.turns,
        deduplicatedRetries: this.deduplicatedRetries,
        rollovers: this.rollovers,
        proactiveRollovers: this.proactiveRollovers,
        reactiveRollovers: this.reactiveRollovers,
        manualRollovers: this.manualRollovers,
        itemsSaved: this.itemsSaved,
        turnLimitIntercepted: this.turnLimitIntercepted,
        upstreamErrors: this.upstreamErrors,
        avgLatencyMs,
        lastLatencyMs: this.lastLatencyMs,
        tokenUsage: { ...this.tokenUsage },
      },
      byMethod: { ...this.byMethod },
      sessions: summaries,
      recentEvents: this.events.slice(),
    };
  }

  /**
   * Resets cumulative statistics and clears the audit event buffer.
   */
  reset(): void {
    this.requests = 0;
    this.turns = 0;
    this.deduplicatedRetries = 0;
    this.rollovers = 0;
    this.proactiveRollovers = 0;
    this.reactiveRollovers = 0;
    this.manualRollovers = 0;
    this.itemsSaved = 0;
    this.turnLimitIntercepted = 0;
    this.upstreamErrors = 0;
    this.latencySumMs = 0;
    this.latencyCount = 0;
    this.lastLatencyMs = 0;
    this.tokenUsage = emptyTokenUsage();
    this.byMethod = {
      remote_compact: 0,
      llm_summary: 0,
      structural_prune: 0,
    };
    this.events = [];
    this.notifyStateChange();
  }

  /**
   * Subscribes to live audit events; returns an unsubscribe callback.
   */
  subscribe(listener: (event: AuditEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Subscribes to non-audit live state changes (e.g. request start/end inFlight updates, stats reset);
   * returns an unsubscribe callback.
   */
  subscribeState(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }
}

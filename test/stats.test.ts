import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StatsCollector,
  emptyTokenUsage,
  extractUsageFromResponsePayload,
} from '../dist/stats.js';
import { SessionStore } from '../dist/session-store.js';
import type { AuditEvent, RolloverResult } from '../dist/types.js';

test('extractUsageFromResponsePayload parses direct usage and nested response.usage', () => {
  assert.deepEqual(emptyTokenUsage(), {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  });

  assert.equal(extractUsageFromResponsePayload(null), null);
  assert.equal(extractUsageFromResponsePayload({ id: 'resp_1' }), null);

  const direct = extractUsageFromResponsePayload({
    id: 'resp_direct',
    usage: {
      input_tokens: 1200,
      output_tokens: 350,
      total_tokens: 1550,
      input_tokens_details: { cached_tokens: 800 },
      output_tokens_details: { reasoning_tokens: 120 },
    },
  });
  assert.deepEqual(direct, {
    inputTokens: 1200,
    outputTokens: 350,
    totalTokens: 1550,
    cachedTokens: 800,
    reasoningTokens: 120,
  });

  // SSE response.completed event shape
  const nested = extractUsageFromResponsePayload({
    type: 'response.completed',
    response: {
      id: 'resp_sse',
      usage: {
        input_tokens: 500,
        output_tokens: 100,
      },
    },
  });
  assert.deepEqual(nested, {
    inputTokens: 500,
    outputTokens: 100,
    totalTokens: 600,
    cachedTokens: 0,
    reasoningTokens: 0,
  });
});

test('StatsCollector tracks inFlight, turns, rollovers, errors, ring buffer, and subscribers', () => {
  const store = new SessionStore();
  const session = store.getOrCreate('sess-telemetry');
  const stats = new StatsCollector();

  const receivedEvents: AuditEvent[] = [];
  const unsubscribe = stats.subscribe((ev) => {
    receivedEvents.push(ev);
  });

  // Request lifecycle & idempotent disposer
  const endReq1 = stats.recordRequestStart(session, 'gpt-5-codex');
  let snap = stats.getSnapshot(store.listSessions());
  assert.equal(snap.totals.requests, 1);
  assert.equal(snap.totals.inFlight, 1);
  assert.equal(snap.sessions[0]?.inFlight, 1);
  assert.equal(snap.sessions[0]?.lastModel, 'gpt-5-codex');

  session.turnCount = 1;
  stats.recordTurnSuccess(session, {
    latencyMs: 200,
    duplicate: false,
    model: 'gpt-5-codex',
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cachedTokens: 40,
      reasoningTokens: 10,
    },
  });
  endReq1();
  endReq1(); // idempotent second call must not underflow

  // Duplicate retry
  const endReq2 = stats.recordRequestStart(session, 'gpt-5-codex');
  stats.recordTurnSuccess(session, {
    latencyMs: 100,
    duplicate: true,
    usage: null,
  });
  endReq2();

  // Rollovers: proactive, reactive, manual
  const rProactive: RolloverResult = {
    rolledOver: true,
    method: 'llm_summary',
    newEpoch: 1,
    newUpstreamSessionId: 'up-1',
    newUpstreamCacheKey: 'ck-1',
    itemsBefore: 40,
    itemsAfter: 8,
    reason: 'turn_limit_reached',
  };
  const rReactive: RolloverResult = {
    rolledOver: true,
    method: 'structural_prune',
    newEpoch: 2,
    newUpstreamSessionId: 'up-2',
    newUpstreamCacheKey: 'ck-2',
    itemsBefore: 30,
    itemsAfter: 10,
    reason: 'session_turn_limit_exceeded',
  };
  const rManual: RolloverResult = {
    rolledOver: true,
    method: 'remote_compact',
    newEpoch: 3,
    newUpstreamSessionId: 'up-3',
    newUpstreamCacheKey: 'ck-3',
    itemsBefore: 20,
    itemsAfter: 5,
    reason: 'manual_force',
  };

  stats.recordRollover(session, rProactive);
  stats.recordError({
    sessionId: session.virtualSessionId,
    code: 'session_turn_limit_exceeded',
    message: 'Intercepted turn limit',
    turnLimitIntercepted: true,
  });
  stats.recordRollover(session, rReactive);
  stats.recordRollover(session, rManual);
  stats.recordError({
    sessionId: session.virtualSessionId,
    code: 'upstream_500',
    message: 'Upstream 500',
  });

  snap = stats.getSnapshot(store.listSessions());
  assert.equal(snap.totals.requests, 2);
  assert.equal(snap.totals.inFlight, 0);
  assert.equal(snap.totals.turns, 1);
  assert.equal(snap.totals.deduplicatedRetries, 1);
  assert.equal(snap.totals.avgLatencyMs, 150);
  assert.equal(snap.totals.lastLatencyMs, 100);
  assert.equal(snap.totals.rollovers, 3);
  assert.equal(snap.totals.proactiveRollovers, 1);
  assert.equal(snap.totals.reactiveRollovers, 1);
  assert.equal(snap.totals.manualRollovers, 1);
  assert.equal(snap.totals.itemsSaved, (40 - 8) + (30 - 10) + (20 - 5));
  assert.equal(snap.totals.turnLimitIntercepted, 1);
  assert.equal(snap.totals.upstreamErrors, 1);
  assert.deepEqual(snap.byMethod, {
    llm_summary: 1,
    structural_prune: 1,
    remote_compact: 1,
  });
  assert.deepEqual(snap.totals.tokenUsage, {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cachedTokens: 40,
    reasoningTokens: 10,
  });

  const sessSummary = snap.sessions[0]!;
  assert.equal(sessSummary.totalTurns, 1);
  assert.equal(sessSummary.rolloverCount, 3);
  assert.deepEqual(sessSummary.lastRollover, rManual);
  assert.deepEqual(sessSummary.tokenUsage, snap.totals.tokenUsage);

  // Subscriber received all 7 events
  assert.equal(receivedEvents.length, 7);
  unsubscribe();

  // Ring buffer caps at 100 events
  for (let i = 0; i < 120; i += 1) {
    stats.addEvent({ type: 'config', message: `cfg ${i}` });
  }
  assert.equal(receivedEvents.length, 7); // unsubscribed
  snap = stats.getSnapshot(store.listSessions());
  assert.equal(snap.recentEvents.length, 100);
  assert.equal(snap.recentEvents[0]?.message, 'cfg 119');

  // Reset clears counters and events
  stats.reset();
  snap = stats.getSnapshot(store.listSessions());
  assert.equal(snap.totals.requests, 0);
  assert.equal(snap.totals.rollovers, 0);
  assert.equal(snap.totals.itemsSaved, 0);
  assert.equal(snap.recentEvents.length, 0);
});

test('SessionStore control methods: listSessions, getSession, markForceRollover, resetSession, deleteSession', () => {
  const store = new SessionStore();
  const s1 = store.getOrCreate('s-1', {
    upstreamSessionId: 'orig-up',
    upstreamCacheKey: 'orig-ck',
  });
  store.getOrCreate('s-2');

  assert.equal(store.listSessions().length, 2);
  assert.equal(store.getSession('s-1')?.virtualSessionId, 's-1');
  assert.equal(store.getSession('missing'), undefined);

  // Mark force rollover
  const marked = store.markForceRollover('s-1');
  assert.ok(marked);
  assert.equal(s1.forceRolloverNext, true);
  assert.equal(store.markForceRollover('missing'), undefined);

  // Mutate anchor/turn state then resetSession
  s1.turnCount = 42;
  store.updateAnchorAfterRollover(
    s1,
    [{ type: 'message', role: 'user', content: 'summary' }],
    [{ type: 'message', role: 'user', content: 'orig' }],
  );
  assert.equal(s1.anchorInputCount, 1);
  assert.ok(s1.anchorBoundaryFingerprint);

  const reset = store.resetSession('s-1');
  assert.ok(reset);
  assert.equal(s1.turnCount, 0);
  assert.equal(s1.compressedPrefix.length, 0);
  assert.equal(s1.anchorInputCount, 0);
  assert.equal(s1.anchorBoundaryFingerprint, undefined);
  assert.equal(s1.forceRolloverNext, false);
  assert.notEqual(s1.upstreamSessionId, 'orig-up');
  assert.notEqual(s1.upstreamCacheKey, 'orig-ck');
  assert.equal(store.resetSession('missing'), undefined);

  // Delete session
  assert.equal(store.deleteSession('s-2'), true);
  assert.equal(store.deleteSession('s-2'), false);
  assert.equal(store.listSessions().length, 1);
});

test('StatsCollector.subscribeState fires on recordRequestStart, disposer, and reset', () => {
  const store = new SessionStore();
  const session = store.getOrCreate('live-state-sess');
  const stats = new StatsCollector();

  let stateChanges = 0;
  const unsub = stats.subscribeState(() => {
    stateChanges += 1;
  });

  const endReq = stats.recordRequestStart(session, 'gpt-5.3-codex');
  assert.equal(stateChanges, 1);
  assert.equal(stats.getSnapshot(store.listSessions()).sessions[0]?.inFlight, 1);

  endReq();
  assert.equal(stateChanges, 2);
  assert.equal(stats.getSnapshot(store.listSessions()).sessions[0]?.inFlight, 0);

  // Idempotent second disposer call must NOT emit another state notification
  endReq();
  assert.equal(stateChanges, 2);

  stats.reset();
  assert.equal(stateChanges, 3);

  unsub();
  const endReq2 = stats.recordRequestStart(session, 'gpt-5.3-codex');
  endReq2();
  assert.equal(stateChanges, 3);
});

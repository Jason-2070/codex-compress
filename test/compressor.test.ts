import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionStore,
  extractSessionKey,
  withSessionLock,
} from '../dist/session-store.js';
import {
  compressAndPrepareRollover,
  splitInputAtSafeBoundary,
} from '../dist/compressor.js';
import type {
  ProxyConfig,
  ResponseInputItem,
  ResponsesApiRequest,
} from '../dist/types.js';

function makeConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  return {
    port: 8787,
    host: '127.0.0.1',
    upstreamBaseUrl: 'https://relay.example.test/v1',
    upstreamApiKey: 'sk-test-key',
    turnLimit: 90,
    keepRecentTurns: 2,
    enableRemoteCompact: false,
    backupDir: '/tmp/codex-compress-test-backups',
    requestTimeoutMs: 5000,
    ...overrides,
  };
}

function userMsg(text: string): ResponseInputItem {
  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  };
}

function assistantMsg(text: string): ResponseInputItem {
  return {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
}

test('extractSessionKey follows header -> prompt_cache_key -> fallback hash priority', () => {
  assert.equal(
    extractSessionKey(
      { 'session-id': 'hdr-sess', 'thread-id': 'hdr-thread' },
      { prompt_cache_key: 'cache-1', instructions: 'sys', input: 'hi' },
    ),
    'hdr-sess',
  );

  assert.equal(
    extractSessionKey(
      { conversation_id: 'conv-42' },
      { prompt_cache_key: 'cache-1', input: 'hi' },
    ),
    'conv-42',
  );

  assert.equal(
    extractSessionKey(
      {},
      { prompt_cache_key: 'cache-only', input: 'hi' },
    ),
    'cache-only',
  );

  const fallbackA = extractSessionKey(
    { authorization: 'Bearer sk-1234567890' },
    { instructions: 'Be helpful', input: 'First prompt' },
  );
  const fallbackB = extractSessionKey(
    { authorization: 'Bearer sk-1234567890' },
    { instructions: 'Be helpful', input: 'First prompt' },
  );
  const fallbackC = extractSessionKey(
    { authorization: 'Bearer sk-1234567890' },
    { instructions: 'Be helpful', input: 'Different prompt' },
  );
  assert.ok(fallbackA.startsWith('fallback-'));
  assert.equal(fallbackA, fallbackB);
  assert.notEqual(fallbackA, fallbackC);
});

test('withSessionLock serializes concurrent async operations per session', async () => {
  const store = new SessionStore();
  const session = store.getOrCreate('lock-test');
  const order: string[] = [];

  const p1 = withSessionLock(session, async () => {
    order.push('start-1');
    await new Promise((r) => setTimeout(r, 25));
    order.push('end-1');
  });

  const p2 = withSessionLock(session, async () => {
    order.push('start-2');
    await new Promise((r) => setTimeout(r, 5));
    order.push('end-2');
  });

  await Promise.all([p1, p2]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
});

test('turn counting deduplicates identical Reconnecting... retries', () => {
  const store = new SessionStore({ dedupWindowMs: 60_000 });
  const session = store.getOrCreate('dedup-test');

  const req1: ResponsesApiRequest = {
    model: 'gpt-5-codex',
    input: [userMsg('turn 1')],
  };
  const r1 = store.recordTurnIfNotDuplicate(session, req1, 1000);
  assert.equal(r1.counted, true);
  assert.equal(r1.isDuplicate, false);
  assert.equal(r1.turnCount, 1);

  // Identical retry within dedup window
  const r1Retry = store.recordTurnIfNotDuplicate(session, req1, 2000);
  assert.equal(r1Retry.counted, false);
  assert.equal(r1Retry.isDuplicate, true);
  assert.equal(r1Retry.turnCount, 1);
  assert.equal(store.isDuplicateRequest(session, req1, 2000), true);

  // New turn increments normally
  const req2: ResponsesApiRequest = {
    model: 'gpt-5-codex',
    input: [userMsg('turn 1'), assistantMsg('ok'), userMsg('turn 2')],
  };
  const r2 = store.recordTurnIfNotDuplicate(session, req2, 3000);
  assert.equal(r2.counted, true);
  assert.equal(r2.turnCount, 2);
});

test('splitInputAtSafeBoundary preserves tool-call pairs across split boundary', () => {
  const items: ResponseInputItem[] = [
    { type: 'message', role: 'developer', content: 'dev prompt' },
    userMsg('turn 1'),
    {
      type: 'function_call',
      call_id: 'call_boundary_1',
      name: 'read_file',
      arguments: '{"path":"a.ts"}',
    },
    // Output appears in turn 2 / after user turn boundary
    userMsg('turn 2'),
    {
      type: 'function_call_output',
      call_id: 'call_boundary_1',
      output: 'file contents',
    },
    assistantMsg('done'),
  ];

  // keepRecentTurns = 1 would naively split at userMsg('turn 2'),
  // orphaning function_call_output(call_boundary_1).
  // The invariant must pull turn 1 into keptItems so both call & output stay together.
  const { headItems, middleItems, keptItems } = splitInputAtSafeBoundary(items, 1);
  assert.equal(headItems.length, 1);
  assert.equal(middleItems.length, 0);
  assert.equal(keptItems.length, 5);
  assert.ok(keptItems.some((i) => i.type === 'function_call' && i.call_id === 'call_boundary_1'));
  assert.ok(keptItems.some((i) => i.type === 'function_call_output' && i.call_id === 'call_boundary_1'));
});

test('Tier 2 /v1/responses summarization drops compressed reasoning items and preserves kept reasoning items intact', async () => {
  const store = new SessionStore();
  const session = store.getOrCreate('tier2-test', {
    upstreamSessionId: 'orig-sess-id',
    upstreamCacheKey: 'orig-cache-key',
  });
  session.turnCount = 90;

  const oldReasoning: ResponseInputItem = {
    type: 'reasoning',
    id: 'rs_old',
    summary: [{ type: 'summary_text', text: 'old thought' }],
    encrypted_content: 'ENCRYPTED_OLD_SECRET_BLOB',
  };
  const keptReasoning: ResponseInputItem = {
    type: 'reasoning',
    id: 'rs_kept',
    summary: [{ type: 'summary_text', text: 'recent thought' }],
    encrypted_content: 'ENCRYPTED_KEPT_SECRET_BLOB',
  };

  const input: ResponseInputItem[] = [
    { type: 'message', role: 'developer', content: 'system rules' },
    userMsg('turn 1'),
    oldReasoning,
    assistantMsg('ans 1'),
    userMsg('turn 2'),
    assistantMsg('ans 2'),
    userMsg('turn 3'),
    keptReasoning,
    assistantMsg('ans 3'),
  ];

  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    return new Response(
      JSON.stringify({
        id: 'resp_summary_1',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: '<session_summary>Turn 1 completed setup.</session_summary>',
              },
            ],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { result, compressedInput } = await compressAndPrepareRollover({
    session,
    request: { model: 'gpt-5-codex', input },
    config: makeConfig({ keepRecentTurns: 2 }),
    reason: 'turn_limit_reached',
    fetchFn: mockFetch,
  });

  assert.equal(capturedUrl, 'https://relay.example.test/v1/responses');
  assert.equal(capturedBody.stream, false);
  assert.equal(capturedBody.store, false);
  assert.notEqual(capturedHeaders['session-id'], 'orig-sess-id');
  assert.notEqual(capturedBody.prompt_cache_key, 'orig-cache-key');

  // Compressed reasoning item must NOT appear in summarization prompt or output
  assert.equal(JSON.stringify(capturedBody).includes('ENCRYPTED_OLD_SECRET_BLOB'), false);
  assert.equal(compressedInput.some((i) => i.id === 'rs_old'), false);

  // Kept reasoning item must be preserved verbatim
  const preserved = compressedInput.find((i) => i.id === 'rs_kept');
  assert.ok(preserved);
  assert.equal(preserved.encrypted_content, 'ENCRYPTED_KEPT_SECRET_BLOB');

  assert.equal(result.rolledOver, true);
  assert.equal(result.method, 'llm_summary');
  assert.equal(result.newEpoch, 1);
  assert.equal(session.turnCount, 0);
  assert.notEqual(session.upstreamSessionId, 'orig-sess-id');
  assert.notEqual(session.upstreamCacheKey, 'orig-cache-key');
  assert.equal(session.anchorInputCount, input.length);
});

test('Tier 1 remote compact falls back to Tier 2 on 404, and Tier 3 structural_prune runs if Tier 2 fails', async () => {
  const store = new SessionStore();
  const session = store.getOrCreate('tier3-test');

  const input: ResponseInputItem[] = [
    { type: 'message', role: 'developer', content: 'dev' },
    userMsg('first user prompt'),
    assistantMsg('reply 1'),
    userMsg('second user prompt'),
    assistantMsg('reply 2'),
    userMsg('third user prompt'),
    assistantMsg('reply 3'),
  ];

  const calledUrls: string[] = [];
  const failingFetch: typeof fetch = async (url) => {
    calledUrls.push(String(url));
    if (String(url).endsWith('/responses/compact')) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response('Upstream Error', { status: 500 });
  };

  const { result, compressedInput } = await compressAndPrepareRollover({
    session,
    request: { model: 'gpt-5-codex', input },
    config: makeConfig({ enableRemoteCompact: true, keepRecentTurns: 1 }),
    reason: 'session_turn_limit_exceeded',
    fetchFn: failingFetch,
  });

  assert.deepEqual(calledUrls, [
    'https://relay.example.test/v1/responses/compact',
    'https://relay.example.test/v1/responses',
  ]);
  assert.equal(result.method, 'structural_prune');
  assert.equal(result.reason, 'session_turn_limit_exceeded');
  // Keeps dev + first user prompt + last 1 turn (third user prompt + reply 3)
  assert.equal(compressedInput.length, 4);
  assert.equal(
    JSON.stringify(compressedInput[1]).includes('first user prompt'),
    true,
  );
  assert.equal(
    JSON.stringify(compressedInput[2]).includes('third user prompt'),
    true,
  );
});

test('reconcileInput slices deltas normally and re-anchors cleanly on Codex-native /compact shrinkage', async () => {
  const store = new SessionStore();
  const session = store.getOrCreate('reconcile-test');

  const initialInput: ResponseInputItem[] = [
    { type: 'message', role: 'developer', content: 'dev' },
    userMsg('turn 1'),
    assistantMsg('ans 1'),
    userMsg('turn 2'),
    assistantMsg('ans 2'),
  ];

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        output_text: '<session_summary>Summary of turn 1</session_summary>',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  await compressAndPrepareRollover({
    session,
    request: { model: 'gpt-5-codex', input: initialInput },
    config: makeConfig({ keepRecentTurns: 1 }),
    reason: 'turn_limit_reached',
    fetchFn: mockFetch,
  });

  // Normal continuation: client appends 2 new items to its 5-item history
  const continuedInput = [...initialInput, userMsg('turn 3'), assistantMsg('ans 3')];
  const normalRec = store.reconcileInput(session, continuedInput);
  assert.equal(normalRec.reanchored, false);
  // compressedPrefix (dev + summary + turn 2 + ans 2 = 4) + 2 delta items = 6
  assert.equal(normalRec.items.length, 6);
  assert.equal(JSON.stringify(normalRec.items[1]).includes('<session_summary>'), true);
  assert.equal(JSON.stringify(normalRec.items[4]).includes('turn 3'), true);

  // Codex-native /compact: input shrinks below anchorInputCount (5) and/or has type: "compaction"
  const compactedByCodex: ResponseInputItem[] = [
    { type: 'message', role: 'developer', content: 'dev' },
    { type: 'compaction', encrypted_content: 'codex_compact_blob' },
    userMsg('turn 4'),
  ];
  const reanchoredRec = store.reconcileInput(session, compactedByCodex);
  assert.equal(reanchoredRec.reanchored, true);
  assert.equal(reanchoredRec.items.length, 3);
  assert.equal(session.anchorInputCount, 0);
  assert.equal(session.compressedPrefix.length, 0);
});

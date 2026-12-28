import crypto from 'node:crypto';
import { fingerprintItem, normalizeInput } from './session-store.js';
import type {
  CompressionMethod,
  ProxyConfig,
  ResponseInputItem,
  ResponsesApiRequest,
  RolloverReason,
  RolloverResult,
  SessionState,
} from './types.js';

export type { RolloverReason };

export interface CompressOptions {
  session: SessionState;
  request: ResponsesApiRequest;
  config: ProxyConfig;
  authHeader?: string;
  reason: RolloverReason;
  /** Optional raw client input before reconciliation (used to compute anchorInputCount if different from request.input) */
  rawClientInput?: ResponseInputItem[];
  fetchFn?: typeof fetch;
}

export interface CompressOutput {
  result: RolloverResult;
  compressedInput: ResponseInputItem[];
}

const HEAD_ROLES = new Set(['system', 'developer']);
const TOOL_CALL_TYPES = new Set(['function_call', 'custom_tool_call']);
const TOOL_OUTPUT_TYPES = new Set(['function_call_output', 'custom_tool_call_output']);

function isHeadItem(item: ResponseInputItem): boolean {
  if (item.type === 'instructions') return true;
  if (item.role && HEAD_ROLES.has(item.role)) return true;
  return false;
}

function isUserMessage(item: ResponseInputItem): boolean {
  return item.role === 'user' || (item.type === 'message' && item.role === 'user');
}

function isReasoningItem(item: ResponseInputItem): boolean {
  return item.type === 'reasoning';
}

export interface SplitResult {
  headItems: ResponseInputItem[];
  middleItems: ResponseInputItem[];
  keptItems: ResponseInputItem[];
}

/**
 * Splits `items` into:
 * - `headItems`: leading system/developer/instructions items
 * - `middleItems`: older turns eligible for compression
 * - `keptItems`: the last `keepRecentTurns` complete turns, expanded backwards
 *   if necessary to preserve tool-call (`call_id`) pairing across the boundary.
 */
export function splitInputAtSafeBoundary(
  items: ResponseInputItem[],
  keepRecentTurns: number,
): SplitResult {
  let headEnd = 0;
  while (headEnd < items.length && isHeadItem(items[headEnd]!)) {
    headEnd += 1;
  }

  const headItems = items.slice(0, headEnd);
  if (headEnd >= items.length) {
    return { headItems, middleItems: [], keptItems: [] };
  }

  const effectiveKeepTurns = Math.max(1, keepRecentTurns);
  const turnStarts: number[] = [];
  for (let i = headEnd; i < items.length; i += 1) {
    if (isUserMessage(items[i]!)) {
      turnStarts.push(i);
    }
  }

  let splitIdx: number;
  if (turnStarts.length <= effectiveKeepTurns) {
    splitIdx = headEnd;
  } else {
    splitIdx = turnStarts[turnStarts.length - effectiveKeepTurns]!;
  }

  // Enforce tool-call pairing invariant across the split boundary:
  // Every function_call_output in keptItems must have its matching function_call in keptItems,
  // and every function_call in keptItems must have its matching function_call_output in keptItems.
  let changed = true;
  while (changed && splitIdx > headEnd) {
    changed = false;
    const keptCallIds = new Set<string>();
    for (let i = splitIdx; i < items.length; i += 1) {
      const item = items[i]!;
      if (
        (TOOL_CALL_TYPES.has(item.type ?? '') || TOOL_OUTPUT_TYPES.has(item.type ?? '')) &&
        typeof item.call_id === 'string' &&
        item.call_id.length > 0
      ) {
        keptCallIds.add(item.call_id);
      }
    }

    if (keptCallIds.size === 0) break;

    let earliestPartner = splitIdx;
    for (let i = headEnd; i < splitIdx; i += 1) {
      const item = items[i]!;
      if (
        (TOOL_CALL_TYPES.has(item.type ?? '') || TOOL_OUTPUT_TYPES.has(item.type ?? '')) &&
        typeof item.call_id === 'string' &&
        keptCallIds.has(item.call_id)
      ) {
        earliestPartner = Math.min(earliestPartner, i);
      }
    }

    if (earliestPartner < splitIdx) {
      // Snap back to the start of the turn containing earliestPartner if one exists
      let snapped = earliestPartner;
      for (let t = turnStarts.length - 1; t >= 0; t -= 1) {
        if (turnStarts[t]! <= earliestPartner) {
          snapped = turnStarts[t]!;
          break;
        }
      }
      splitIdx = Math.max(headEnd, snapped);
      changed = true;
    }
  }

  return {
    headItems,
    middleItems: items.slice(headEnd, splitIdx),
    keptItems: items.slice(splitIdx),
  };
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          if (typeof rec.text === 'string') return rec.text;
          if (typeof rec.input_text === 'string') return rec.input_text;
          if (typeof rec.output_text === 'string') return rec.output_text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function truncateForPrompt(text: string, maxLen = 4000): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n...[truncated ${text.length - maxLen} chars]`;
}

/**
 * Serializes compressible middle items into a text transcript for LLM summarization.
 * Drops `reasoning` items completely so encrypted_content is never mutated or leaked.
 */
function serializeMiddleForSummary(middleItems: ResponseInputItem[]): string {
  const lines: string[] = [];
  for (const item of middleItems) {
    if (isReasoningItem(item)) {
      continue;
    }
    const type = item.type ?? 'message';
    if (TOOL_CALL_TYPES.has(type)) {
      const name = item.name ?? 'tool';
      const callId = item.call_id ?? '';
      const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? '');
      lines.push(`[tool_call ${name} id=${callId}]: ${truncateForPrompt(args, 2000)}`);
      continue;
    }
    if (TOOL_OUTPUT_TYPES.has(type)) {
      const callId = item.call_id ?? '';
      const out = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
      lines.push(`[tool_output id=${callId}]: ${truncateForPrompt(out, 2000)}`);
      continue;
    }
    const role = item.role ?? type;
    const text = extractTextContent(item.content);
    if (text.trim().length > 0) {
      lines.push(`[${role}]: ${truncateForPrompt(text, 4000)}`);
    }
  }
  return lines.join('\n\n');
}

function buildAuthHeaders(config: ProxyConfig, authHeader?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.upstreamApiKey) {
    headers.Authorization = config.upstreamApiKey.startsWith('Bearer ')
      ? config.upstreamApiKey
      : `Bearer ${config.upstreamApiKey}`;
  } else if (authHeader) {
    headers.Authorization = authHeader;
  }
  return headers;
}

/**
 * Parses text output from a non-streaming OpenAI Responses API JSON payload.
 */
export function parseResponsesOutputText(data: Record<string, unknown>): string {
  if (typeof data.output_text === 'string' && data.output_text.trim().length > 0) {
    return data.output_text.trim();
  }
  if (Array.isArray(data.output)) {
    const chunks: string[] = [];
    for (const item of data.output) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === 'string' && rec.text.trim().length > 0) {
        chunks.push(rec.text.trim());
      }
      if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if (
            (p.type === 'output_text' || p.type === 'text' || p.type === undefined) &&
            typeof p.text === 'string' &&
            p.text.trim().length > 0
          ) {
            chunks.push(p.text.trim());
          }
        }
      }
    }
    if (chunks.length > 0) {
      return chunks.join('\n').trim();
    }
  }
  return '';
}

async function tryRemoteCompact(
  middleItems: ResponseInputItem[],
  request: ResponsesApiRequest,
  config: ProxyConfig,
  authHeader: string | undefined,
  fetchFn: typeof fetch,
): Promise<ResponseInputItem[] | null> {
  // Drop reasoning items from the compacted slice
  const compactable = middleItems.filter((item) => !isReasoningItem(item));
  if (compactable.length === 0) return [];

  const url = `${config.upstreamBaseUrl}/responses/compact`;
  const headers = buildAuthHeaders(config, authHeader);
  const body = {
    model: config.compactModel ?? config.upstreamModel ?? request.model,
    input: compactable,
    ...(request.instructions ? { instructions: request.instructions } : {}),
  };

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });

    if (!res.ok) {
      return null;
    }

    const json = (await res.json()) as Record<string, unknown>;
    if (Array.isArray(json.output)) {
      return json.output as ResponseInputItem[];
    }
    if (Array.isArray(json.input)) {
      return json.input as ResponseInputItem[];
    }
    return null;
  } catch {
    return null;
  }
}

async function tryLlmSummary(
  middleItems: ResponseInputItem[],
  request: ResponsesApiRequest,
  config: ProxyConfig,
  authHeader: string | undefined,
  fetchFn: typeof fetch,
): Promise<ResponseInputItem | null> {
  const transcript = serializeMiddleForSummary(middleItems);
  if (transcript.trim().length === 0) {
    return null;
  }

  const freshSessionId = crypto.randomUUID();
  const freshCacheKey = crypto.randomUUID();
  const url = `${config.upstreamBaseUrl}/responses`;
  const headers: Record<string, string> = {
    ...buildAuthHeaders(config, authHeader),
    'session-id': freshSessionId,
    'thread-id': freshSessionId,
  };

  const summaryInstructions =
    'You are a technical session-handoff compressor. Summarize the provided engineering conversation history into a concise, structured handoff wrapped in <session_summary>...</session_summary> tags. Preserve key architectural decisions, file paths, symbol names, completed work, failing tests/errors, and active constraints. Omit verbose tool output and chit-chat.';

  const body: ResponsesApiRequest = {
    model: config.compactModel ?? config.upstreamModel ?? request.model,
    instructions: summaryInstructions,
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `Summarize the following earlier conversation turns into <session_summary>:\n\n${transcript}`,
          },
        ],
      },
    ],
    stream: false,
    store: false,
    prompt_cache_key: freshCacheKey,
  };

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });

    if (!res.ok) {
      return null;
    }

    const json = (await res.json()) as Record<string, unknown>;
    const rawText = parseResponsesOutputText(json);
    if (!rawText) {
      return null;
    }

    const wrapped = rawText.includes('<session_summary>')
      ? rawText
      : `<session_summary>\n${rawText}\n</session_summary>`;

    return {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: wrapped }],
    };
  } catch {
    return null;
  }
}

function buildStructuralPrunePrefix(
  headItems: ResponseInputItem[],
  middleItems: ResponseInputItem[],
  keptItems: ResponseInputItem[],
): ResponseInputItem[] {
  const firstUser = middleItems.find((item) => isUserMessage(item) && !isReasoningItem(item));
  const prefix: ResponseInputItem[] = [...headItems];
  if (firstUser) {
    prefix.push(firstUser);
  }
  prefix.push(...keptItems);
  return prefix;
}

/**
 * Compresses conversation history and rotates the upstream session credentials.
 *
 * Supports both:
 * 1. `compressAndPrepareRollover(options: CompressOptions): Promise<CompressOutput>`
 * 2. `compressAndPrepareRollover(session, config, reason, authHeader?, model?, instructions?): Promise<RolloverResult>`
 */
export async function compressAndPrepareRollover(
  options: CompressOptions,
): Promise<CompressOutput>;
export async function compressAndPrepareRollover(
  session: SessionState,
  config: ProxyConfig,
  reason: RolloverReason,
  authHeader?: string,
  model?: string,
  instructions?: string,
): Promise<RolloverResult>;
export async function compressAndPrepareRollover(
  optionsOrSession: CompressOptions | SessionState,
  configArg?: ProxyConfig,
  reasonArg?: RolloverReason,
  authHeaderArg?: string,
  modelArg?: string,
  instructionsArg?: string,
): Promise<CompressOutput | RolloverResult> {
  const isOptionsCall = 'session' in optionsOrSession && 'config' in optionsOrSession;

  const session = isOptionsCall ? optionsOrSession.session : optionsOrSession;
  const config = isOptionsCall ? optionsOrSession.config : configArg!;
  const reason = isOptionsCall ? optionsOrSession.reason : reasonArg!;
  const authHeader = isOptionsCall ? optionsOrSession.authHeader : authHeaderArg;
  const fetchFn = isOptionsCall ? (optionsOrSession.fetchFn ?? fetch) : fetch;
  const rawClientInput = isOptionsCall ? optionsOrSession.rawClientInput : undefined;

  const request: ResponsesApiRequest = isOptionsCall
    ? optionsOrSession.request
    : {
        model: modelArg ?? config.compactModel ?? config.upstreamModel ?? 'gpt-4.1',
        input: session.history.slice(),
        ...(instructionsArg ? { instructions: instructionsArg } : {}),
      };

  const items = normalizeInput(request.input);
  const itemsBefore = items.length;
  const oldPrefixLen = session.compressedPrefix.length;
  const oldAnchorCount = session.anchorInputCount;

  const { headItems, middleItems, keptItems } = splitInputAtSafeBoundary(
    items,
    config.keepRecentTurns,
  );

  let method: CompressionMethod = 'structural_prune';
  let compressedInput: ResponseInputItem[];

  if (middleItems.length === 0) {
    // Nothing to compress; keep all items verbatim
    compressedInput = [...headItems, ...keptItems];
    method = 'structural_prune';
  } else {
    let resolved: ResponseInputItem[] | null = null;

    // Tier 1: Remote compact (opt-in only)
    if (config.enableRemoteCompact) {
      const remoteItems = await tryRemoteCompact(
        middleItems,
        request,
        config,
        authHeader,
        fetchFn,
      );
      if (remoteItems !== null) {
        resolved = [...headItems, ...remoteItems, ...keptItems];
        method = 'remote_compact';
      }
    }

    // Tier 2: Internal non-streamed /v1/responses summarization
    if (resolved === null) {
      const summaryItem = await tryLlmSummary(
        middleItems,
        request,
        config,
        authHeader,
        fetchFn,
      );
      if (summaryItem !== null) {
        resolved = [...headItems, summaryItem, ...keptItems];
        method = 'llm_summary';
      }
    }

    // Tier 3: Deterministic structural prune
    if (resolved === null) {
      resolved = buildStructuralPrunePrefix(headItems, middleItems, keptItems);
      method = 'structural_prune';
    }

    compressedInput = resolved;
  }

  // Rotate upstream session credentials and reset epoch/turnCount
  const newUpstreamSessionId = crypto.randomUUID();
  const newUpstreamCacheKey = crypto.randomUUID();
  const newEpoch = session.epoch + 1;

  session.upstreamSessionId = newUpstreamSessionId;
  session.upstreamCacheKey = newUpstreamCacheKey;
  session.epoch = newEpoch;
  session.turnCount = 0;
  session.compressedPrefix = compressedInput.slice();
  session.history = compressedInput.slice();
  session.updatedAt = Date.now();

  // Update anchor metadata so subsequent requests slice only new client delta items
  if (rawClientInput) {
    session.anchorInputCount = rawClientInput.length;
    session.anchorBoundaryFingerprint =
      rawClientInput.length > 0
        ? fingerprintItem(rawClientInput[rawClientInput.length - 1]!)
        : undefined;
  } else if (oldAnchorCount === 0) {
    session.anchorInputCount = items.length;
    session.anchorBoundaryFingerprint =
      items.length > 0 ? fingerprintItem(items[items.length - 1]!) : undefined;
  } else {
    const deltaCount = Math.max(0, items.length - oldPrefixLen);
    session.anchorInputCount = oldAnchorCount + deltaCount;
    if (items.length > 0) {
      session.anchorBoundaryFingerprint = fingerprintItem(items[items.length - 1]!);
    }
  }

  const result: RolloverResult = {
    rolledOver: true,
    method,
    newEpoch,
    newUpstreamSessionId,
    newUpstreamCacheKey,
    itemsBefore,
    itemsAfter: compressedInput.length,
    reason,
  };

  if (isOptionsCall) {
    return { result, compressedInput };
  }
  return result;
}

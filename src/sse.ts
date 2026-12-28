import type { ServerResponse } from 'node:http';
import type { SseEvent } from './types.js';

/**
 * Parses buffered SSE text into complete SseEvent objects plus any trailing incomplete chunk.
 * Supports both \n\n and \r\n\r\n boundaries and multi-line data: fields.
 */
export function parseSseBuffer(buffer: string): { events: SseEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() ?? '';
  const events: SseEvent[] = [];

  for (const block of parts) {
    if (block.trim() === '') continue;

    let eventName: string | undefined;
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue; // SSE comment / keepalive
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }

      if (field === 'event') {
        eventName = value;
      } else if (field === 'data') {
        dataLines.push(value);
      } else if (field === 'id') {
        id = value;
      }
    }

    if (dataLines.length === 0 && eventName === undefined && id === undefined) {
      continue;
    }

    const data = dataLines.join('\n');
    let json: Record<string, unknown> | null = null;
    if (data && data !== '[DONE]') {
      try {
        const parsed = JSON.parse(data) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
    }

    events.push({
      ...(eventName !== undefined ? { event: eventName } : {}),
      ...(id !== undefined ? { id } : {}),
      data,
      json,
    });
  }

  return { events, rest };
}

/**
 * Serializes an SseEvent back into wire format with a trailing blank line.
 */
export function serializeSseEvent(ev: SseEvent): string {
  const lines: string[] = [];
  if (ev.id !== undefined) {
    lines.push(`id: ${ev.id}`);
  }
  if (ev.event !== undefined) {
    lines.push(`event: ${ev.event}`);
  }
  const dataLines = ev.data.split('\n');
  for (const line of dataLines) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join('\n')}\n\n`;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

/**
 * Checks whether a JSON error payload (HTTP or SSE) indicates session_turn_limit_exceeded.
 */
export function isTurnLimitExceededPayload(payload: unknown): boolean {
  const obj = asRecord(payload);
  if (!obj) return false;

  if (obj.code === 'session_turn_limit_exceeded') return true;

  const errObj = asRecord(obj.error);
  if (errObj?.code === 'session_turn_limit_exceeded') return true;

  const respObj = asRecord(obj.response);
  const respErr = asRecord(respObj?.error);
  if (respErr?.code === 'session_turn_limit_exceeded') return true;

  const msg =
    (typeof obj.message === 'string' && obj.message) ||
    (typeof errObj?.message === 'string' && errObj.message) ||
    (typeof respErr?.message === 'string' && respErr.message) ||
    '';

  return msg.includes('session_turn_limit_exceeded');
}

/**
 * Checks whether a parsed SSE event signals session_turn_limit_exceeded.
 */
export function isTurnLimitExceededEvent(ev: SseEvent): boolean {
  const type = typeof ev.json?.type === 'string' ? ev.json.type : ev.event;
  if (type === 'error' || type === 'response.failed') {
    return isTurnLimitExceededPayload(ev.json);
  }
  return false;
}

function isPrologueFlushTrigger(ev: SseEvent): boolean {
  const type = typeof ev.json?.type === 'string' ? ev.json.type : ev.event;
  return (
    type === 'response.output_item.added' ||
    type === 'response.content_part.added' ||
    type === 'response.output_text.delta' ||
    type === 'response.completed'
  );
}

function extractResponseIdFromEvent(ev: SseEvent): string | undefined {
  const resp = asRecord(ev.json?.response);
  if (typeof resp?.id === 'string') return resp.id;
  if (typeof ev.json?.response_id === 'string') return ev.json.response_id;
  return undefined;
}

export type SseForwardResult =
  | { status: 'rollover_needed' }
  | {
      status: 'streamed';
      responseId?: string;
      completed: boolean;
      completedResponse?: Record<string, unknown> | null;
    };

/**
 * Streams an upstream Responses API SSE body to the client ServerResponse with
 * prologue hold-back: events are buffered until `response.output_item.added`
 * (or `response.completed`) so that a pre-output `session_turn_limit_exceeded`
 * SSE error can trigger a seamless rollover on the same client HTTP connection.
 */
export async function streamSseWithPrologueHoldback(
  upstreamBody: ReadableStream<Uint8Array>,
  upstreamHeaders: Headers,
  clientRes: ServerResponse,
): Promise<SseForwardResult> {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const prologue: SseEvent[] = [];
  let flushed = false;
  let responseId: string | undefined;
  let completed = false;
  let completedResponse: Record<string, unknown> | null = null;

  const flushPrologue = () => {
    if (flushed) return;
    flushed = true;
    const contentType = upstreamHeaders.get('content-type') ?? 'text/event-stream; charset=utf-8';
    clientRes.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    for (const ev of prologue) {
      clientRes.write(serializeSseEvent(ev));
    }
    prologue.length = 0;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseSseBuffer(buffer);
      buffer = rest;

      for (const ev of events) {
        const maybeId = extractResponseIdFromEvent(ev);
        if (maybeId) responseId = maybeId;

        const type = typeof ev.json?.type === 'string' ? ev.json.type : ev.event;
        if (ev.event === 'response.completed' || type === 'response.completed') {
          completed = true;
          completedResponse = ev.json ?? null;
        }

        if (!flushed) {
          if (isTurnLimitExceededEvent(ev)) {
            await reader.cancel().catch(() => {});
            return { status: 'rollover_needed' };
          }
          prologue.push(ev);
          if (isPrologueFlushTrigger(ev)) {
            flushPrologue();
          }
        } else {
          clientRes.write(serializeSseEvent(ev));
        }
      }
    }

    // Flush any trailing decoder bytes / final event
    buffer += decoder.decode();
    if (buffer.trim() !== '') {
      const { events } = parseSseBuffer(`${buffer}\n\n`);
      for (const ev of events) {
        const maybeId = extractResponseIdFromEvent(ev);
        if (maybeId) responseId = maybeId;
        const type = typeof ev.json?.type === 'string' ? ev.json.type : ev.event;
        if (ev.event === 'response.completed' || type === 'response.completed') {
          completed = true;
          completedResponse = ev.json ?? null;
        }

        if (!flushed) {
          if (isTurnLimitExceededEvent(ev)) {
            return { status: 'rollover_needed' };
          }
          prologue.push(ev);
        } else {
          clientRes.write(serializeSseEvent(ev));
        }
      }
    }

    if (!flushed) {
      flushPrologue();
    }

    clientRes.end();
    return {
      status: 'streamed',
      ...(responseId !== undefined ? { responseId } : {}),
      completed,
      completedResponse,
    };
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (!flushed && !clientRes.headersSent) {
      throw err;
    }
    clientRes.end();
    return {
      status: 'streamed',
      ...(responseId !== undefined ? { responseId } : {}),
      completed,
      completedResponse,
    };
  }
}

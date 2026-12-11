'use strict';

import { translate } from './i18n';
import { googleGenerativeAiPartsText } from './provider-parsers';
import { ProviderApiError, type RequestUrlFunction } from './provider-request';
import type { PluginSettings } from './types';

/**
 * Extract delta text from an OpenAI Chat SSE chunk.
 * Shape: { choices: [{ delta: { content: "..." } }] }
 */
function openAiChatDelta(json: Record<string, unknown>): string {
  const choices = json.choices as Array<{ delta?: { content?: string } }> | undefined;
  return choices?.[0]?.delta?.content || '';
}

/**
 * Extract delta text from an Anthropic Messages SSE chunk.
 * Event types:
 *   content_block_delta → { delta: { text: "..." } }
 */
function anthropicDelta(json: Record<string, unknown>): string {
  if (json.type === 'content_block_delta') {
    const delta = json.delta as { text?: string } | undefined;
    return delta?.text || '';
  }
  return '';
}

/**
 * Extract delta text from a Google Gemini generateContent SSE chunk.
 * Shape: { candidates: [{ content: { parts: [{ text: "...", thought?: boolean }] } }] }
 */
function googleGenerativeAiDelta(json: Record<string, unknown>): string {
  return googleGenerativeAiPartsText(json);
}

/**
 * Detect a provider error delivered as an SSE payload inside an HTTP 200 stream.
 * These bypass the `response.status >= 400` guard, so without this they would be
 * extracted as empty deltas and later misreported as "non-JSON LLM output".
 *   Anthropic:         { type: 'error', error: { type, message } }
 *   OpenAI-compatible: { error: { message, type, code } }
 * Returns a human-readable error message for an error payload, or null otherwise.
 */
export function streamErrorMessage(json: Record<string, unknown>): string | null {
  const messageFromError = (value: unknown): string | null => {
    if (!value || typeof value !== 'object') return null;
    const err = value as { message?: unknown; type?: unknown; status?: unknown };
    if (typeof err.message === 'string' && err.message) return err.message;
    if (typeof err.type === 'string' && err.type) return err.type;
    if (typeof err.status === 'string' && err.status) return err.status;
    return null;
  };
  // Anthropic: an explicit error event is an error even if its details are sparse.
  if (json.type === 'error') {
    return messageFromError(json.error) ?? 'Provider returned a streaming error';
  }
  // OpenAI-compatible / Gemini: { error: { message, type, status, code } }. Only treat it
  // as an error when it actually carries a message/type/status, so a stray empty `error: {}`
  // (or a code-only object) in an otherwise-normal chunk does not abort the stream.
  return messageFromError(json.error);
}

export type DeltaExtractor = (json: Record<string, unknown>) => string;

export function deltaExtractorForFormat(format: string): DeltaExtractor | null {
  switch (format) {
    case 'openai-chat':
      return openAiChatDelta;
    case 'anthropic-messages':
      return anthropicDelta;
    case 'google-generative-ai':
      return googleGenerativeAiDelta;
    default:
      return null;
  }
}

/**
 * Parse a buffer of SSE text into individual data payloads.
 * Returns { events: parsed JSON objects, rest: unconsumed buffer }.
 */
export function parseSseBuffer(buffer: string, extractDelta: DeltaExtractor): { deltas: string[]; rest: string } {
  const deltas: string[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const chunks = normalized.split('\n\n');
  const rest = normalized.endsWith('\n\n') ? '' : (chunks.pop() ?? '');
  const eventChunks = normalized.endsWith('\n\n') ? chunks.slice(0, -1) : chunks;

  for (const eventChunk of eventChunks) {
    const dataLines: string[] = [];
    for (const line of eventChunk.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(line.startsWith('data: ') ? 6 : 5);
      dataLines.push(data);
    }
    if (dataLines.length === 0) continue;

    const data = dataLines.join('\n');
    if (data.trim() === '[DONE]') continue;
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue; // skip non-JSON SSE lines (keep-alives, partial frames)
    }
    // Provider errors arrive as a 200-status SSE payload — surface them instead of
    // swallowing them, so a transient overload/quota error is not misreported downstream.
    const errorMessage = streamErrorMessage(json);
    if (errorMessage) {
      const errObj = json.error && typeof json.error === 'object' ? (json.error as { code?: unknown }) : null;
      const code = errObj && typeof errObj.code === 'number' && Number.isInteger(errObj.code) ? errObj.code : 0;
      const httpStatus = code >= 400 && code < 600 ? code : 0;
      throw new ProviderApiError(errorMessage, httpStatus, JSON.stringify(json));
    }
    const delta = extractDelta(json);
    if (delta) deltas.push(delta);
  }
  return { deltas, rest };
}

export interface StreamProgress {
  accumulated: string;
  done: boolean;
}

async function doStreamingRequestUrl(
  requestUrlImpl: RequestUrlFunction,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  extractDelta: DeltaExtractor,
  onProgress: ((progress: StreamProgress) => void) | undefined,
  settings: PluginSettings | null | undefined,
): Promise<string> {
  let response: Awaited<ReturnType<RequestUrlFunction>>;
  try {
    response = await requestUrlImpl({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      throw: false,
    });
  } catch (e: unknown) {
    throw new Error(
      translate(settings || null, 'errorProviderRequestFailed', {
        label: 'Streaming',
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  }

  if (response.status >= 400) {
    throw new ProviderApiError(
      translate(settings || null, 'errorProviderApiStatus', {
        label: 'Streaming',
        status: response.status,
        excerpt: (response.text || '').slice(0, 500),
      }),
      response.status,
      response.text || '',
    );
  }

  let accumulated = '';
  const text = response.text || '';
  const buffer = text.endsWith('\n\n') ? text : `${text}\n\n`;
  const result = parseSseBuffer(buffer, extractDelta);
  for (const delta of result.deltas) {
    accumulated += delta;
  }
  if (result.deltas.length > 0) {
    onProgress?.({ accumulated, done: false });
  }

  onProgress?.({ accumulated, done: true });
  return accumulated;
}

/**
 * Perform an Obsidian requestUrl call that asks providers for SSE output and parses
 * the complete response text. requestUrl is one-shot, so progress arrives after
 * the HTTP request completes rather than per network chunk.
 */
export async function streamingRequestUrl(
  requestUrlImpl: RequestUrlFunction,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  extractDelta: DeltaExtractor,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
  settings?: PluginSettings | null,
): Promise<string> {
  const timeoutMs = settings?.streamingTimeoutMs ?? 120000;
  let settled = false;
  let abortListener: (() => void) | null = null;
  let abortPromise: Promise<never> | null = null;

  if (signal) {
    if (signal.aborted) throw new Error('Streaming request aborted');
    abortPromise = (async () => {
      await new Promise<void>((resolve) => {
        abortListener = () => {
          settled = true;
          resolve();
        };
        signal.addEventListener('abort', abortListener, { once: true });
      });
      throw new Error('Streaming request aborted');
    })();
  }

  let timeoutId: number | null = null;
  const timeoutPromise = (async () => {
    await new Promise<void>((resolve) => {
      timeoutId = activeWindow.setTimeout(() => {
        settled = true;
        resolve();
      }, timeoutMs);
    });
    throw new Error(`Streaming timed out after ${timeoutMs}ms`);
  })();

  const safeOnProgress = onProgress
    ? (progress: StreamProgress) => {
        if (settled || signal?.aborted) return;
        onProgress(progress);
      }
    : undefined;

  try {
    const requestPromise = doStreamingRequestUrl(
      requestUrlImpl,
      url,
      headers,
      body,
      extractDelta,
      safeOnProgress,
      settings,
    );
    return await Promise.race(
      abortPromise ? [requestPromise, timeoutPromise, abortPromise] : [requestPromise, timeoutPromise],
    );
  } finally {
    settled = true;
    if (timeoutId !== null) activeWindow.clearTimeout(timeoutId);
    if (signal && abortListener) signal.removeEventListener('abort', abortListener);
  }
}

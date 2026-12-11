'use strict';

import { translate } from './i18n';
import {
  buildAnthropicMessagesBody,
  buildGeminiBody,
  buildOpenAiChatBody,
  buildOpenAiResponsesBody,
} from './provider-bodies';
import {
  cardsFromAnthropicToolUse,
  googleGenerativeAiFailureReason,
  textFromAnthropicMessagesResponse,
  textFromGoogleGenerativeAiResponse,
  textFromOpenAiChatResponse,
  textFromOpenAiResponsesResponse,
} from './provider-parsers';
import {
  endpointUrl,
  ProviderApiError,
  type RequestUrlFunction,
  requestJsonBodyWithStructuredFallback,
  shouldRetryWithoutStructuredOutput,
} from './provider-request';
import { parseCardsJson } from './schema';
import {
  API_FORMATS,
  getApiAuthType,
  getApiBaseUrl,
  getApiFormat,
  getApiKey,
  getApiPreset,
  modelForApi,
} from './settings';
import { deltaExtractorForFormat, type StreamProgress, streamingRequestUrl } from './streaming';
import type { PluginSettings, RawCard } from './types';

export {
  buildAnthropicMessagesBody,
  buildGeminiBody,
  buildOpenAiChatBody,
  buildOpenAiResponsesBody,
  tokenLimitFieldForOpenAiChat,
} from './provider-bodies';

function requiredDeltaExtractor(format: string) {
  const extractor = deltaExtractorForFormat(format);
  if (!extractor) throw new Error(`Streaming not supported for format: ${format}`);
  return extractor;
}

/* ---------- Helpers ---------- */

export function parseApiHeaders(raw: string, settings?: PluginSettings | null): Record<string, string> {
  const text = (raw || '').trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text);
    } catch (e: unknown) {
      throw new Error(
        translate(settings || null, 'errorCustomHeadersJsonParse', {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(translate(settings || null, 'errorCustomHeadersJsonObject'));
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && k.trim()) headers[k.trim()] = v;
    }
    return headers;
  }

  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) {
      throw new Error(translate(settings || null, 'errorCustomHeadersLineFormat'));
    }
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) headers[key] = value;
  }
  return headers;
}

function authHeaders(settings: PluginSettings): Record<string, string> {
  const authType = getApiAuthType(settings);
  if (authType === 'none') return {};
  const key = getApiKey(settings);
  if (!key) {
    const envVar = (settings.apiKeyEnvVar || getApiPreset(settings).envVar || '').trim();
    const hint = envVar ? translate(settings, 'errorApiKeyEnvHint', { envVar }) : '';
    throw new Error(translate(settings, 'errorApiKeyMissing', { hint }));
  }
  if (authType === 'bearer') return { authorization: `Bearer ${key}` };
  if (authType === 'x-api-key') return { 'x-api-key': key };
  if (authType === 'x-goog-api-key') return { 'x-goog-api-key': key };
  if (authType === 'api-key') return { 'api-key': key };
  return { authorization: `Bearer ${key}` };
}

function buildApiHeaders(settings: PluginSettings, extra?: Record<string, string>): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...authHeaders(settings),
    ...(extra || {}),
    ...parseApiHeaders(settings.apiHeaders, settings),
  };
}

async function summarizeViaAnthropicMessages(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
) {
  const url = endpointUrl(getApiBaseUrl(settings), ['/messages']);
  const json = await requestJsonBodyWithStructuredFallback(
    requestUrlImpl,
    'Anthropic-compatible',
    url,
    buildApiHeaders(settings, { 'anthropic-version': '2023-06-01' }),
    buildAnthropicMessagesBody(system, user, settings),
    buildAnthropicMessagesBody(system, user, settings, { structured: false }),
    settings,
  );

  const toolCards = cardsFromAnthropicToolUse(json, settings);
  if (toolCards) return toolCards;

  return parseCardsJson(textFromAnthropicMessagesResponse(json), settings);
}

async function summarizeViaOpenAiChat(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
) {
  const url = endpointUrl(getApiBaseUrl(settings), ['/chat/completions']);
  const json = await requestJsonBodyWithStructuredFallback(
    requestUrlImpl,
    'OpenAI-compatible Chat',
    url,
    buildApiHeaders(settings),
    buildOpenAiChatBody(system, user, settings),
    buildOpenAiChatBody(system, user, settings, { structured: false }),
    settings,
  );
  return parseCardsJson(textFromOpenAiChatResponse(json), settings);
}

async function summarizeViaOpenAiResponses(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
) {
  const url = endpointUrl(getApiBaseUrl(settings), ['/responses']);
  const json = await requestJsonBodyWithStructuredFallback(
    requestUrlImpl,
    'OpenAI Responses',
    url,
    buildApiHeaders(settings),
    buildOpenAiResponsesBody(system, user, settings),
    buildOpenAiResponsesBody(system, user, settings, { structured: false }),
    settings,
  );
  return parseCardsJson(textFromOpenAiResponsesResponse(json).trim(), settings);
}

function splitUrlHash(rawUrl: string): [string, string] {
  const hashIndex = rawUrl.indexOf('#');
  return hashIndex >= 0 ? [rawUrl.slice(0, hashIndex), rawUrl.slice(hashIndex)] : [rawUrl, ''];
}

export function geminiEndpointUrl(baseUrl: string, rawModel: string, streaming: boolean): string {
  const strippedModel = rawModel
    .trim()
    .replace(/^models\//i, '')
    .trim();
  const model = encodeURIComponent(strippedModel);
  const [beforeHash, hash] = splitUrlHash(baseUrl.trim());
  const qIndex = beforeHash.indexOf('?');
  const rawPath = qIndex >= 0 ? beforeHash.slice(0, qIndex) : beforeHash;
  const rawQuery = qIndex >= 0 ? beforeHash.slice(qIndex + 1) : '';
  const basePath = rawPath.replace(/\/+$/, '');
  const hasGenerate = /:generateContent$/i.test(basePath);
  const hasStream = /:streamGenerateContent$/i.test(basePath);

  let targetPath: string;
  if (streaming) {
    if (hasStream) {
      targetPath = basePath;
    } else if (hasGenerate) {
      targetPath = basePath.replace(/:generateContent$/i, ':streamGenerateContent');
    } else {
      targetPath = `${basePath}/models/${model}:streamGenerateContent`;
    }
  } else if (hasGenerate) {
    targetPath = basePath;
  } else if (hasStream) {
    targetPath = basePath.replace(/:streamGenerateContent$/i, ':generateContent');
  } else {
    targetPath = `${basePath}/models/${model}:generateContent`;
  }

  const params = new URLSearchParams(rawQuery);
  if (streaming) {
    const kept = [...params.entries()].filter(([k]) => k.toLowerCase() !== 'alt');
    kept.push(['alt', 'sse']);
    const qs = new URLSearchParams(kept).toString();
    return `${targetPath}?${qs}${hash}`;
  }

  const kept = [...params.entries()].filter(([k, v]) => !(k.toLowerCase() === 'alt' && v.toLowerCase() === 'sse'));
  const qs = new URLSearchParams(kept).toString();
  return qs ? `${targetPath}?${qs}${hash}` : `${targetPath}${hash}`;
}

async function summarizeViaGoogleGenerativeAi(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
) {
  const url = geminiEndpointUrl(getApiBaseUrl(settings), modelForApi(settings), false);
  const headers = buildApiHeaders(settings);
  const json = await requestJsonBodyWithStructuredFallback(
    requestUrlImpl,
    'Google Gemini',
    url,
    headers,
    buildGeminiBody(system, user, settings),
    buildGeminiBody(system, user, settings, { structured: false }),
    settings,
  );
  const text = textFromGoogleGenerativeAiResponse(json);
  if (!text) {
    const reason = googleGenerativeAiFailureReason(json);
    if (reason) throw new Error(`Google Gemini returned no text: ${reason}`);
  }
  return parseCardsJson(text, settings);
}

// Accept Obsidian's requestUrl as a typed callback so tests can inject the transport.
export async function summarizeViaApi(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
): Promise<RawCard[]> {
  const format = getApiFormat(settings);
  switch (format) {
    case 'openai-chat':
      return summarizeViaOpenAiChat(requestUrlImpl, system, user, settings);
    case 'openai-responses':
      return summarizeViaOpenAiResponses(requestUrlImpl, system, user, settings);
    case 'google-generative-ai':
      return summarizeViaGoogleGenerativeAi(requestUrlImpl, system, user, settings);
    default:
      return summarizeViaAnthropicMessages(requestUrlImpl, system, user, settings);
  }
}

export function supportsStreaming(settings: PluginSettings): boolean {
  if (!settings.streaming) return false;
  const format = getApiFormat(settings);
  return !!deltaExtractorForFormat(format);
}

async function streamSummarizeViaOpenAiChat(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
) {
  const url = endpointUrl(getApiBaseUrl(settings), ['/chat/completions']);
  const headers = buildApiHeaders(settings);
  const body = buildOpenAiChatBody(system, user, settings, { structured: false });
  body.stream = true;
  const extractor = requiredDeltaExtractor('openai-chat');
  const text = await streamingRequestUrl(requestUrlImpl, url, headers, body, extractor, onProgress, signal, settings);
  return parseCardsJson(text.trim(), settings);
}

async function streamSummarizeViaAnthropicMessages(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
) {
  const url = endpointUrl(getApiBaseUrl(settings), ['/messages']);
  const headers = buildApiHeaders(settings, { 'anthropic-version': '2023-06-01' });
  const body = buildAnthropicMessagesBody(system, user, settings, { structured: false });
  body.stream = true;
  const extractor = requiredDeltaExtractor('anthropic-messages');
  const text = await streamingRequestUrl(requestUrlImpl, url, headers, body, extractor, onProgress, signal, settings);
  return parseCardsJson(text.trim(), settings);
}

function isGeminiStreamingEndpointUnsupported(error: unknown): boolean {
  if (!(error instanceof ProviderApiError)) return false;
  if (error.status === 405 || error.status === 501) return true;
  if (error.status === 404) {
    const text = error.body || error.message;
    return !/models\/[^\s]*\s+is\s+not\s+found|model\b[^.\n]*not\s+found/i.test(text);
  }
  return false;
}

async function streamSummarizeViaGoogleGenerativeAi(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
) {
  const url = geminiEndpointUrl(getApiBaseUrl(settings), modelForApi(settings), true);
  const headers = buildApiHeaders(settings);
  const baseExtractor = requiredDeltaExtractor('google-generative-ai');
  const streamState: { lastFailureReason: string | null } = { lastFailureReason: null };
  const extractor = (json: Record<string, unknown>) => {
    const reason = googleGenerativeAiFailureReason(json);
    if (reason) streamState.lastFailureReason = reason;
    return baseExtractor(json);
  };

  let text: string;
  try {
    text = await streamingRequestUrl(
      requestUrlImpl,
      url,
      headers,
      buildGeminiBody(system, user, settings),
      extractor,
      onProgress,
      signal,
      settings,
    );
  } catch (e: unknown) {
    if (signal?.aborted) throw e;
    if (isGeminiStreamingEndpointUnsupported(e)) {
      console.warn(
        '[parallel-reader] Google Gemini streaming endpoint unsupported; falling back to non-streaming generateContent',
        e,
      );
      return summarizeViaGoogleGenerativeAi(requestUrlImpl, system, user, settings);
    }
    if (
      !(
        e instanceof ProviderApiError &&
        (e.status === 400 || e.status === 422) &&
        shouldRetryWithoutStructuredOutput(e)
      )
    ) {
      throw e;
    }
    console.warn(
      '[parallel-reader] Google Gemini structured streaming rejected; retrying without structured output',
      e,
    );
    streamState.lastFailureReason = null;
    text = await streamingRequestUrl(
      requestUrlImpl,
      url,
      headers,
      buildGeminiBody(system, user, settings, { structured: false }),
      extractor,
      onProgress,
      signal,
      settings,
    );
  }

  const trimmed = text.trim();
  if (!trimmed && streamState.lastFailureReason) {
    throw new Error(`Google Gemini returned no text: ${streamState.lastFailureReason}`);
  }
  return parseCardsJson(trimmed, settings);
}

export async function summarizeViaApiStreaming(
  requestUrlImpl: RequestUrlFunction,
  system: string,
  user: string,
  settings: PluginSettings,
  onProgress?: (progress: StreamProgress) => void,
  signal?: AbortSignal,
): Promise<RawCard[]> {
  const format = getApiFormat(settings);
  switch (format) {
    case 'openai-chat':
      return streamSummarizeViaOpenAiChat(requestUrlImpl, system, user, settings, onProgress, signal);
    case 'anthropic-messages':
      return streamSummarizeViaAnthropicMessages(requestUrlImpl, system, user, settings, onProgress, signal);
    case 'google-generative-ai':
      return streamSummarizeViaGoogleGenerativeAi(requestUrlImpl, system, user, settings, onProgress, signal);
    default:
      throw new Error(`Streaming not supported for format: ${format}`);
  }
}

// Accept Obsidian's requestUrl as a typed callback so tests can inject the transport.
export async function testApiBackend(requestUrlImpl: RequestUrlFunction, settings: PluginSettings): Promise<string> {
  await summarizeViaApi(requestUrlImpl, '只输出 JSON：{"cards":[]}', '连通性测试：请原样输出 {"cards":[]}', settings);
  const format = getApiFormat(settings);
  return `${getApiPreset(settings).label} / ${API_FORMATS[format].label}`;
}

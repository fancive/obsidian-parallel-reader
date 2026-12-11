const { assert, t, baseSettings, openAiCardsResponse, setRequestUrlMock } = require('./test-setup');

// ── prompt.ts ──

const enPrompt = t.buildPrompts('Hello world', {
  ...baseSettings,
  promptLanguage: 'en',
  minCards: 3,
  maxCards: 7,
});
assert.ok(enPrompt.system.includes('3-7'), 'card range in system prompt');
assert.ok(enPrompt.system.includes('English'), 'language instruction in english prompt');
assert.ok(enPrompt.user.includes('Source document:'), 'english user prompt prefix');
assert.ok(enPrompt.user.includes('Hello world'), 'content in user prompt');

const zhPrompt = t.buildPrompts('你好世界', {
  ...baseSettings,
  promptLanguage: 'zh',
  minCards: 2,
  maxCards: 5,
});
assert.ok(zhPrompt.system.includes('2-5'), 'zh card range');
assert.ok(zhPrompt.system.includes('中文'), 'chinese language instruction');
assert.ok(zhPrompt.user.includes('你好世界'), 'zh content');

const customPrompt = t.buildPrompts('doc', {
  ...baseSettings,
  promptLanguage: 'en',
  minCards: 1,
  maxCards: 3,
  customSystemPrompt: 'Generate {minCards} to {maxCards} cards. {languageInstruction}',
});
assert.ok(customPrompt.system.includes('Generate 1 to 3 cards'), 'custom prompt variable substitution');
assert.ok(customPrompt.system.includes('Non-overridable output contract'), 'contract appended to custom prompt');

const longDoc = 'x'.repeat(25000);
const truncated = t.buildPrompts(longDoc, {
  ...baseSettings,
  promptLanguage: 'en',
  minCards: 1,
  maxCards: 3,
  maxDocChars: 20000,
});
assert.ok(truncated.user.includes('[Document truncated]'), 'truncation marker');
assert.ok(truncated.user.length < 25000, 'content actually truncated');

// ── provider body builders ──

const chatBody = t.buildOpenAiChatBody('sys', 'usr', { ...baseSettings, apiMaxTokens: 200 });
assert.strictEqual(chatBody.model, 'gpt-5.1', 'model stripped');
assert.strictEqual(chatBody.messages.length, 2, 'system + user messages');
assert.ok(chatBody.response_format, 'has structured output');

const chatUnstructured = t.buildOpenAiChatBody('sys', 'usr', baseSettings, { structured: false });
assert.strictEqual(chatUnstructured.response_format, undefined, 'no structured output when disabled');

const anthBody = t.buildAnthropicMessagesBody('sys', 'usr', {
  ...baseSettings,
  apiProvider: 'anthropic',
  apiFormat: 'anthropic-messages',
  model: 'claude-sonnet-4-6',
});
assert.ok(anthBody.tools, 'has tools for structured output');
assert.strictEqual(anthBody.tools[0].name, 'record_parallel_reader_cards');
assert.strictEqual(anthBody.system, 'sys', 'system prompt set');

const respBody = t.buildOpenAiResponsesBody('sys', 'usr', baseSettings);
assert.strictEqual(respBody.instructions, 'sys', 'instructions set');
assert.strictEqual(respBody.input, 'usr', 'input set');
assert.ok(respBody.text, 'has text format');

const gemBody = t.buildGeminiBody('sys', 'usr', {
  ...baseSettings,
  apiProvider: 'google',
  apiFormat: 'google-generative-ai',
  apiMaxTokens: 8192,
  model: 'gemini-4-hydrogen',
});
assert.strictEqual(gemBody.systemInstruction.parts[0].text, 'sys');
assert.strictEqual(gemBody.contents[0].parts[0].text, 'usr');
assert.strictEqual(gemBody.generationConfig.maxOutputTokens, 8192);
assert.strictEqual(gemBody.generationConfig.responseMimeType, 'application/json');
assert.ok(gemBody.generationConfig.responseJsonSchema, 'structured Gemini body includes responseJsonSchema');
assert.strictEqual('temperature' in gemBody.generationConfig, false, 'buildGeminiBody omits temperature');

const gemUnstructured = t.buildGeminiBody(
  'sys',
  'usr',
  { ...baseSettings, apiProvider: 'google', apiFormat: 'google-generative-ai', model: 'gemini-4-hydrogen' },
  { structured: false },
);
assert.strictEqual(gemUnstructured.generationConfig.responseMimeType, undefined);
assert.strictEqual(gemUnstructured.generationConfig.responseJsonSchema, undefined);
assert.strictEqual('temperature' in gemUnstructured.generationConfig, false);

// ── geminiEndpointUrl ──
assert.strictEqual(
  t.geminiEndpointUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini-4-hydrogen', false),
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
  'standard non-streaming Gemini URL',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://generativelanguage.googleapis.com/v1beta/', 'models/gemini-4-hydrogen', false),
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
  'strips trailing slash and leading models/ prefix',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://generativelanguage.googleapis.com/v1beta', 'MODELS/gemini-4-hydrogen', true),
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse',
  'streaming Gemini URL strips case-insensitive models/ prefix and appends alt=sse',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:generateContent', 'ignored', false),
  'https://proxy.example/v1beta/models/custom:generateContent',
  'preserves explicit :generateContent URL for non-streaming',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:generateContent?key=k1', 'ignored', true),
  'https://proxy.example/v1beta/models/custom:streamGenerateContent?key=k1&alt=sse',
  'swaps :generateContent to :streamGenerateContent and preserves query params',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:streamGenerateContent', 'ignored', true),
  'https://proxy.example/v1beta/models/custom:streamGenerateContent?alt=sse',
  'adds alt=sse when :streamGenerateContent omits it',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:streamGenerateContent?alt=sse', 'ignored', true),
  'https://proxy.example/v1beta/models/custom:streamGenerateContent?alt=sse',
  'does not duplicate alt=sse when already present',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:streamGenerateContent?alt=sse', 'ignored', false),
  'https://proxy.example/v1beta/models/custom:generateContent',
  'swaps :streamGenerateContent to :generateContent and strips alt=sse cleanly',
);
assert.strictEqual(
  t.geminiEndpointUrl(
    'https://proxy.example/v1beta/models/custom:streamGenerateContent?key=k1&alt=sse',
    'ignored',
    false,
  ),
  'https://proxy.example/v1beta/models/custom:generateContent?key=k1',
  'strips alt=sse while retaining other query params',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta?key=example', 'gemini-4-hydrogen', true),
  'https://proxy.example/v1beta/models/gemini-4-hydrogen:streamGenerateContent?key=example&alt=sse',
  'plain baseUrl with query params appends /models/... before query and adds alt=sse',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/?key=example', 'gemini-4-hydrogen', false),
  'https://proxy.example/v1beta/models/gemini-4-hydrogen:generateContent?key=example',
  'plain baseUrl with trailing slash and query params preserves query cleanly for non-streaming',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta?key=example#frag', 'gemini-4-hydrogen', true),
  'https://proxy.example/v1beta/models/gemini-4-hydrogen:streamGenerateContent?key=example&alt=sse#frag',
  'plain baseUrl with query and #fragment keeps #fragment at the end',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta#frag', 'gemini-4-hydrogen', false),
  'https://proxy.example/v1beta/models/gemini-4-hydrogen:generateContent#frag',
  'plain baseUrl with #fragment appends path before #fragment',
);
assert.strictEqual(
  t.geminiEndpointUrl(
    'https://proxy.example/v1beta/models/custom:streamGenerateContent?key=k1&ALT=sse',
    'ignored',
    true,
  ),
  'https://proxy.example/v1beta/models/custom:streamGenerateContent?key=k1&alt=sse',
  'replaces case-insensitive ALT=sse without duplicating alt param',
);
assert.strictEqual(
  t.geminiEndpointUrl('https://proxy.example/v1beta/models/custom:generateContent?alt=sse', 'ignored', false),
  'https://proxy.example/v1beta/models/custom:generateContent',
  'strips alt=sse even when non-streaming URL already ends with :generateContent?alt=sse',
);
assert.strictEqual(
  t.geminiEndpointUrl(
    'https://proxy.example/v1beta/models/custom:generateContent?key=example&ALT=SSE#frag',
    'ignored',
    false,
  ),
  'https://proxy.example/v1beta/models/custom:generateContent?key=example#frag',
  'strips case-insensitive ALT=SSE from :generateContent URL while keeping other params and #fragment',
);

assert.strictEqual(
  t.tokenLimitFieldForOpenAiChat({ ...baseSettings, apiProvider: 'openai' }),
  'max_completion_tokens',
  'OpenAI uses max_completion_tokens',
);
assert.strictEqual(
  t.tokenLimitFieldForOpenAiChat({ ...baseSettings, apiProvider: 'openrouter' }),
  'max_tokens',
  'OpenRouter uses max_tokens',
);

// ── parseApiHeaders ──

assert.deepStrictEqual(
  t.parseApiHeaders('{"X-Custom": "value", "Authorization": "Bearer tok"}'),
  { 'X-Custom': 'value', Authorization: 'Bearer tok' },
  'parseApiHeaders: JSON object input',
);
assert.deepStrictEqual(t.parseApiHeaders(''), {}, 'parseApiHeaders: empty string returns empty object');
assert.deepStrictEqual(t.parseApiHeaders('  '), {}, 'parseApiHeaders: whitespace-only returns empty object');
assert.deepStrictEqual(
  t.parseApiHeaders('X-Custom: value\nAuthorization: Bearer tok'),
  { 'X-Custom': 'value', Authorization: 'Bearer tok' },
  'parseApiHeaders: line-based input',
);
assert.deepStrictEqual(
  t.parseApiHeaders('# comment\nX-Key: val\n\n# another\nY-Key: val2'),
  { 'X-Key': 'val', 'Y-Key': 'val2' },
  'parseApiHeaders: comments and blank lines skipped',
);
assert.throws(
  () => t.parseApiHeaders('{ invalid json }', baseSettings),
  /parse failed|JSON/i,
  'parseApiHeaders: malformed JSON throws',
);
assert.throws(
  () => t.parseApiHeaders('[1, 2, 3]', baseSettings),
  /Header.*value|format/i,
  'parseApiHeaders: JSON array input throws line format error',
);
assert.throws(
  () => t.parseApiHeaders('InvalidHeader', baseSettings),
  /Header.*value|format/i,
  'parseApiHeaders: missing colon throws',
);
assert.deepStrictEqual(
  t.parseApiHeaders('{"valid": "yes", "number": 42, "null": null}'),
  { valid: 'yes' },
  'parseApiHeaders: non-string values filtered from JSON',
);
assert.deepStrictEqual(
  t.parseApiHeaders('Authorization: Bearer abc:def:ghi'),
  { Authorization: 'Bearer abc:def:ghi' },
  'parseApiHeaders: value with colons preserved',
);

// ── summarizeDocument ──

async function testSummarizeDocumentAnchorSorting() {
  const prev = require('./test-setup').getRequestUrlMock();
  setRequestUrlMock(async () =>
    openAiCardsResponse([
      { title: 'Second', anchor: 'second anchor', gist: 'G2', bullets: ['B2'] },
      { title: 'First', anchor: 'first anchor', gist: 'G1', bullets: ['B1'] },
    ]),
  );

  let sections;
  try {
    sections = await t.summarizeDocument(
      'intro\nfirst anchor\nmiddle\nsecond anchor\nend',
      { ...baseSettings, streaming: false, promptLanguage: 'en', minCards: 1, maxCards: 3, maxDocChars: 10000 },
      { phase: 'queued', onCancel: () => {}, throwIfCancelled: () => {}, setPhase: () => {} },
    );
  } finally {
    setRequestUrlMock(prev);
  }

  assert.deepStrictEqual(
    sections.map((s) => s.title),
    ['First', 'Second'],
    'sorts by anchor line',
  );
  assert.deepStrictEqual(
    sections.map((s) => s.startLine),
    [1, 3],
    'resolves anchor lines',
  );
}

async function testStructuredOutputFallback() {
  const prev = require('./test-setup').getRequestUrlMock();
  let callCount = 0;
  setRequestUrlMock(async () => {
    callCount++;
    if (callCount === 1) {
      return {
        status: 400,
        json: { error: 'response_format is not supported' },
        text: JSON.stringify({ error: 'response_format is not supported' }),
      };
    }
    return openAiCardsResponse([{ title: 'Fallback', anchor: 'fallback anchor', gist: 'G', bullets: ['B'] }]);
  });

  try {
    const sections = await t.summarizeDocument(
      'intro\nfallback anchor\nend',
      { ...baseSettings, streaming: false, promptLanguage: 'en', minCards: 1, maxCards: 3, maxDocChars: 10000 },
      { phase: 'queued', onCancel: () => {}, throwIfCancelled: () => {}, setPhase: () => {} },
    );
    assert.strictEqual(callCount, 2, 'structured output fallback made two requests');
    assert.strictEqual(sections[0].title, 'Fallback', 'fallback response parsed correctly');
  } finally {
    setRequestUrlMock(prev);
  }
}

async function testStructuredOutputNonRetryableError() {
  const prev = require('./test-setup').getRequestUrlMock();
  setRequestUrlMock(async () => ({
    status: 500,
    json: { error: 'Internal server error' },
    text: JSON.stringify({ error: 'Internal server error' }),
  }));

  try {
    await assert.rejects(
      () =>
        t.summarizeDocument(
          'test content',
          { ...baseSettings, streaming: false, promptLanguage: 'en', minCards: 1, maxCards: 3, maxDocChars: 10000 },
          { phase: 'queued', onCancel: () => {}, throwIfCancelled: () => {}, setPhase: () => {} },
        ),
      /500/,
      'non-retryable error (500) is not caught by structured fallback',
    );
  } finally {
    setRequestUrlMock(prev);
  }
}

async function testProviderMissingApiKey() {
  await assert.rejects(
    () =>
      t.summarizeViaApi(
        async () => {
          throw new Error('request should not be sent');
        },
        'system JSON',
        'user',
        { ...baseSettings, apiKey: '', apiKeyEnvVar: '', uiLanguage: 'en' },
      ),
    /API key is not set/,
  );
}

async function testProviderHeaderJsonError() {
  await assert.rejects(
    () =>
      t.summarizeViaApi(
        async () => {
          throw new Error('request should not be sent');
        },
        'system JSON',
        'user',
        { ...baseSettings, apiHeaders: '{"x":', uiLanguage: 'en' },
      ),
    /Custom headers JSON parse failed/,
  );
}

async function testProviderResponseNonJson() {
  await assert.rejects(
    () =>
      t.summarizeViaApi(async () => ({ status: 200, text: '<html>not json</html>' }), 'system JSON', 'user', {
        ...baseSettings,
        uiLanguage: 'en',
      }),
    /OpenAI-compatible Chat returned non-JSON/,
  );
}

async function testProviderRequestFailure() {
  await assert.rejects(
    () =>
      t.summarizeViaApi(
        async () => {
          throw new Error('network down');
        },
        'system JSON',
        'user',
        { ...baseSettings, uiLanguage: 'en' },
      ),
    /OpenAI-compatible Chat request failed: network down/,
  );
}

async function testProviderApiStatusError() {
  await assert.rejects(
    () =>
      t.summarizeViaApi(async () => ({ status: 500, text: 'upstream exploded' }), 'system JSON', 'user', {
        ...baseSettings,
        uiLanguage: 'en',
      }),
    /OpenAI-compatible Chat API returned HTTP 500: upstream exploded/,
  );
}

async function testAnthropicToolUseParsing() {
  const cards = await t.summarizeViaApi(
    async (req) => {
      const body = JSON.parse(req.body);
      assert.strictEqual(body.tools[0].name, 'record_parallel_reader_cards');
      return {
        status: 200,
        json: {
          content: [
            {
              type: 'tool_use',
              name: 'record_parallel_reader_cards',
              input: { cards: [{ title: 'A', anchor: 'quote', gist: 'gist', bullets: ['one'] }] },
            },
          ],
        },
      };
    },
    'system JSON',
    'user',
    {
      ...baseSettings,
      apiProvider: 'anthropic',
      apiFormat: 'anthropic-messages',
      apiBaseUrl: 'https://api.anthropic.com/v1',
      apiAuthType: 'x-api-key',
      model: 'anthropic/claude-sonnet-4-6',
    },
  );
  assert.deepStrictEqual(cards, [{ title: 'A', anchor: 'quote', gist: 'gist', bullets: ['one'] }]);
}

const geminiSettings = {
  ...baseSettings,
  apiProvider: 'google',
  apiFormat: 'google-generative-ai',
  apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiAuthType: 'x-goog-api-key',
  apiMaxTokens: 8192,
  model: 'models/gemini-4-hydrogen',
  uiLanguage: 'en',
};

async function testGeminiNonStreamingThoughtFilteringAndErrors() {
  const payload = JSON.stringify({
    cards: [{ title: 'Gemini Card', anchor: 'quote', gist: 'gist', bullets: ['b1'] }],
  });
  let seenReq = null;
  const cards = await t.summarizeViaApi(
    async (req) => {
      seenReq = req;
      return {
        status: 200,
        json: {
          candidates: [
            {
              content: {
                parts: [{ text: 'thinking about structure...', thought: true }, { text: payload }],
              },
              finishReason: 'STOP',
            },
          ],
        },
        text: '',
      };
    },
    'system JSON',
    'user',
    geminiSettings,
  );
  assert.strictEqual(
    seenReq.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
  );
  assert.strictEqual(seenReq.headers['x-goog-api-key'], 'test-key');
  assert.strictEqual('temperature' in JSON.parse(seenReq.body).generationConfig, false);
  assert.deepStrictEqual(cards, [{ title: 'Gemini Card', anchor: 'quote', gist: 'gist', bullets: ['b1'] }]);

  // Empty output with MAX_TOKENS surfaces actionable reason
  await assert.rejects(
    () =>
      t.summarizeViaApi(
        async () => ({
          status: 200,
          json: {
            candidates: [
              {
                content: { parts: [{ text: 'spent all tokens thinking', thought: true }] },
                finishReason: 'MAX_TOKENS',
              },
            ],
          },
          text: '',
        }),
        'system JSON',
        'user',
        geminiSettings,
      ),
    /Google Gemini returned no text: output hit MAX_TOKENS/,
  );

  // Empty output with promptFeedback.blockReason surfaces block reason
  await assert.rejects(
    () =>
      t.summarizeViaApi(
        async () => ({
          status: 200,
          json: { promptFeedback: { blockReason: 'SAFETY' } },
          text: '',
        }),
        'system JSON',
        'user',
        geminiSettings,
      ),
    /Google Gemini returned no text: prompt blocked \(SAFETY\)/,
  );
}

async function testGeminiStreamingHappyPathAndFallbacks() {
  const cardJson = JSON.stringify({
    cards: [{ title: 'Streamed Gemini', anchor: 'anchor line', gist: 'gist', bullets: ['item'] }],
  });
  const half = Math.floor(cardJson.length / 2);
  const part1 = cardJson.slice(0, half);
  const part2 = cardJson.slice(half);

  // Happy path with thought chunks filtered out and progress emitted
  const progress = [];
  let seenReq = null;
  const cards = await t.summarizeViaApiStreaming(
    async (req) => {
      seenReq = req;
      const sse = [
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thought...', thought: true }] } }] })}`,
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: part1 }] } }] })}`,
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: part2 }] }, finishReason: 'STOP' }] })}`,
      ].join('\n\n');
      return { status: 200, json: null, text: `${sse}\n\n` };
    },
    'system JSON',
    'user',
    geminiSettings,
    (p) => progress.push(p),
  );
  assert.strictEqual(
    seenReq.url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse',
  );
  assert.strictEqual(seenReq.headers['x-goog-api-key'], 'test-key');
  const sentBody = JSON.parse(seenReq.body);
  assert.strictEqual(sentBody.generationConfig.responseMimeType, 'application/json');
  assert.strictEqual('temperature' in sentBody.generationConfig, false);
  assert.deepStrictEqual(cards, [{ title: 'Streamed Gemini', anchor: 'anchor line', gist: 'gist', bullets: ['item'] }]);
  assert.strictEqual(progress[progress.length - 1].done, true);

  // Structured-output 400 fallback retries once without responseMimeType / responseJsonSchema
  const bodies = [];
  const fallbackCards = await t.summarizeViaApiStreaming(
    async (req) => {
      bodies.push(JSON.parse(req.body));
      if (bodies.length === 1) {
        return {
          status: 400,
          json: null,
          text: JSON.stringify({ error: { code: 400, message: 'Unknown field: responseJsonSchema' } }),
        };
      }
      return {
        status: 200,
        json: null,
        text: `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: cardJson }] }, finishReason: 'STOP' }] })}\n\n`,
      };
    },
    'system JSON',
    'user',
    geminiSettings,
  );
  assert.strictEqual(bodies.length, 2, 'Gemini streaming structured fallback retries once');
  assert.ok(bodies[0].generationConfig.responseJsonSchema, 'first request uses structured output');
  assert.strictEqual(bodies[1].generationConfig.responseJsonSchema, undefined, 'retry omits responseJsonSchema');
  assert.strictEqual(bodies[1].generationConfig.responseMimeType, undefined, 'retry omits responseMimeType');
  assert.deepStrictEqual(fallbackCards, [
    { title: 'Streamed Gemini', anchor: 'anchor line', gist: 'gist', bullets: ['item'] },
  ]);

  // Empty output with MAX_TOKENS in SSE chunk surfaces actionable failure reason
  await assert.rejects(
    () =>
      t.summarizeViaApiStreaming(
        async () => ({
          status: 200,
          json: null,
          text: `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'thinking', thought: true }] }, finishReason: 'MAX_TOKENS' }],
          })}\n\n`,
        }),
        'system JSON',
        'user',
        geminiSettings,
      ),
    /Google Gemini returned no text: output hit MAX_TOKENS/,
  );

  // Empty output with SAFETY finishReason in SSE chunk surfaces failure reason
  await assert.rejects(
    () =>
      t.summarizeViaApiStreaming(
        async () => ({
          status: 200,
          json: null,
          text: `data: ${JSON.stringify({ candidates: [{ finishReason: 'SAFETY' }] })}\n\n`,
        }),
        'system JSON',
        'user',
        geminiSettings,
      ),
    /Google Gemini returned no text: stopped with finishReason=SAFETY/,
  );

  // In-stream RESOURCE_EXHAUSTED error is surfaced directly
  await assert.rejects(
    () =>
      t.summarizeViaApiStreaming(
        async () => ({
          status: 200,
          json: null,
          text: `data: ${JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })}\n\n`,
        }),
        'system JSON',
        'user',
        geminiSettings,
      ),
    /RESOURCE_EXHAUSTED/,
  );

  // Streaming HTTP >= 400 error is a ProviderApiError with status/body (and model-not-found 404 is not retried)
  let nonRetryCalls = 0;
  await assert.rejects(
    () =>
      t.summarizeViaApiStreaming(
        async () => {
          nonRetryCalls++;
          return {
            status: 404,
            json: null,
            text: '{"error":{"code":404,"status":"NOT_FOUND","message":"models/bad is not found"}}',
          };
        },
        'system JSON',
        'user',
        geminiSettings,
      ),
    (err) => {
      assert.ok(err instanceof t.ProviderApiError, 'streaming HTTP >= 400 throws ProviderApiError');
      assert.strictEqual(err.status, 404);
      assert.ok(err.body.includes('NOT_FOUND'));
      return true;
    },
  );
  assert.strictEqual(nonRetryCalls, 1, 'model-not-found 404 fails fast in 1 request without fallback');

  // Proxy lacking :streamGenerateContent returns 404 "unsupported on this route":
  // must fall back once to :generateContent and NOT retry :streamGenerateContent
  {
    const seenUrls = [];
    const proxyCards = await t.summarizeViaApiStreaming(
      async (req) => {
        seenUrls.push(req.url);
        if (seenUrls.length === 1) {
          return { status: 404, json: null, text: 'unsupported on this route' };
        }
        return {
          status: 200,
          json: {
            candidates: [{ content: { parts: [{ text: cardJson }] }, finishReason: 'STOP' }],
          },
          text: '',
        };
      },
      'system JSON',
      'user',
      geminiSettings,
    );
    assert.strictEqual(seenUrls.length, 2, '404 route error falls back once to :generateContent');
    assert.ok(seenUrls[0].includes(':streamGenerateContent?alt=sse'), 'first request targets streaming endpoint');
    assert.ok(seenUrls[1].endsWith(':generateContent'), 'fallback targets non-streaming :generateContent');
    assert.deepStrictEqual(proxyCards, [
      { title: 'Streamed Gemini', anchor: 'anchor line', gist: 'gist', bullets: ['item'] },
    ]);
  }

  // Proxy returning 405 Method Not Allowed on :streamGenerateContent also falls back once to :generateContent
  {
    const seenUrls = [];
    const fallback405Cards = await t.summarizeViaApiStreaming(
      async (req) => {
        seenUrls.push(req.url);
        if (seenUrls.length === 1) {
          return { status: 405, json: null, text: 'Method Not Allowed' };
        }
        return {
          status: 200,
          json: {
            candidates: [{ content: { parts: [{ text: cardJson }] }, finishReason: 'STOP' }],
          },
          text: '',
        };
      },
      'system JSON',
      'user',
      geminiSettings,
    );
    assert.strictEqual(seenUrls.length, 2, '405 falls back once to :generateContent');
    assert.ok(seenUrls[1].endsWith(':generateContent'));
    assert.deepStrictEqual(fallback405Cards, [
      { title: 'Streamed Gemini', anchor: 'anchor line', gist: 'gist', bullets: ['item'] },
    ]);
  }

  // Aborted streaming call must NOT issue a retry or fallback even if the response looks retryable
  {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(
      () =>
        t.summarizeViaApiStreaming(
          async () => {
            calls++;
            controller.abort();
            return {
              status: 400,
              json: null,
              text: JSON.stringify({ error: { code: 400, message: 'Unknown field: responseJsonSchema' } }),
            };
          },
          'system JSON',
          'user',
          geminiSettings,
          undefined,
          controller.signal,
        ),
      /abort|400/i,
    );
    assert.strictEqual(calls, 1, 'aborted Gemini streaming call never fires a second request');
  }
}

// cancellationNoticeKey
assert.strictEqual(
  t.cancellationNoticeKey({ backend: 'api' }, { phase: 'generating' }),
  'cancelRequestedApiInFlight',
  'API cancellation should explain that the in-flight network request cannot be aborted',
);
assert.strictEqual(
  t.cancellationNoticeKey({ backend: 'claude-code' }, { phase: 'generating' }),
  'cancelRequested',
  'CLI cancellation can use the generic cancellation notice',
);
assert.strictEqual(
  t.cancellationNoticeKey({ backend: 'api' }, { phase: 'reading' }),
  'cancelRequested',
  'API cancellation outside the request phase can use the generic notice',
);

(async () => {
  await testSummarizeDocumentAnchorSorting();
  await testStructuredOutputFallback();
  await testStructuredOutputNonRetryableError();
  await testProviderMissingApiKey();
  await testProviderHeaderJsonError();
  await testProviderResponseNonJson();
  await testProviderRequestFailure();
  await testProviderApiStatusError();
  await testAnthropicToolUseParsing();
  await testGeminiNonStreamingThoughtFilteringAndErrors();
  await testGeminiStreamingHappyPathAndFallbacks();
  console.log('providers tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

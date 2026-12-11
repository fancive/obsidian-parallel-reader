const { assert, requireSourceModule, cleanup } = require('./direct-test-setup');

(async () => {
  try {
    const streaming = await requireSourceModule('src/streaming.ts');
    const { ProviderApiError } = await requireSourceModule('src/provider-request.ts');

    const openAiExtractor = streaming.deltaExtractorForFormat('openai-chat');
    const anthropicExtractor = streaming.deltaExtractorForFormat('anthropic-messages');
    const geminiExtractor = streaming.deltaExtractorForFormat('google-generative-ai');

    assert.ok(openAiExtractor);
    assert.ok(anthropicExtractor);
    assert.ok(geminiExtractor);
    assert.strictEqual(streaming.deltaExtractorForFormat('unknown-format'), null);
    assert.strictEqual(streaming.deltaExtractorForFormat('openai-responses'), null);

    assert.strictEqual(openAiExtractor({ choices: [{ delta: { content: 'hello' } }] }), 'hello');
    assert.strictEqual(openAiExtractor({ choices: [{ delta: {} }] }), '');
    assert.strictEqual(openAiExtractor({}), '');

    assert.strictEqual(anthropicExtractor({ type: 'content_block_delta', delta: { text: 'world' } }), 'world');
    assert.strictEqual(anthropicExtractor({ type: 'content_block_start' }), '');
    assert.strictEqual(anthropicExtractor({}), '');

    assert.strictEqual(
      geminiExtractor({
        candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: ' part ' }] } }],
      }),
      ' part ',
    );
    assert.strictEqual(
      geminiExtractor({ candidates: [{ content: { parts: [{ text: 'only', thought: true }] } }] }),
      '',
    );
    assert.strictEqual(geminiExtractor({}), '');

    // ── parseSseBuffer ──
    const single = streaming.parseSseBuffer('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', openAiExtractor);
    assert.deepStrictEqual(single.deltas, ['hi']);
    assert.strictEqual(single.rest, '');

    const multi = streaming.parseSseBuffer(
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: {"choices":[{"delta":{"content":"b"}}]}\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(multi.deltas, ['a', 'b']);

    const incomplete = streaming.parseSseBuffer('data: {"choices":[{"delta":{"content":"partial"}}]}', openAiExtractor);
    assert.deepStrictEqual(incomplete.deltas, []);
    assert.ok(incomplete.rest.length > 0);

    const withDone = streaming.parseSseBuffer(
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(withDone.deltas, ['x']);

    const withComments = streaming.parseSseBuffer(
      ': keep-alive\nevent: message\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(withComments.deltas, ['ok']);

    const crlf = streaming.parseSseBuffer('data: {"choices":[{"delta":{"content":"crlf"}}]}\r\n\r\n', openAiExtractor);
    assert.deepStrictEqual(crlf.deltas, ['crlf']);

    const multiLine = streaming.parseSseBuffer(
      'data: {"choices":[{"delta":\ndata: {"content":"split"}}]}\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(multiLine.deltas, ['split']);

    const malformed = streaming.parseSseBuffer(
      'data: not-json\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(malformed.deltas, ['ok']);

    const anthEvent = streaming.parseSseBuffer(
      'data: {"type":"content_block_delta","delta":{"text":"ant"}}\n\ndata: {"type":"message_stop"}\n\n',
      anthropicExtractor,
    );
    assert.deepStrictEqual(anthEvent.deltas, ['ant']);

    const noSpace = streaming.parseSseBuffer('data:{"choices":[{"delta":{"content":"ns"}}]}\n\n', openAiExtractor);
    assert.deepStrictEqual(noSpace.deltas, ['ns']);

    const empty = streaming.parseSseBuffer('', openAiExtractor);
    assert.deepStrictEqual(empty.deltas, []);

    // ── streamErrorMessage: provider errors delivered as a 200-status SSE payload ──
    assert.strictEqual(
      streaming.streamErrorMessage({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
      'Overloaded',
    );
    assert.strictEqual(
      streaming.streamErrorMessage({ type: 'error', error: { type: 'overloaded_error' } }),
      'overloaded_error',
    );
    assert.strictEqual(streaming.streamErrorMessage({ type: 'error' }), 'Provider returned a streaming error');
    assert.strictEqual(streaming.streamErrorMessage({ error: { message: 'Quota exceeded' } }), 'Quota exceeded');
    // Gemini error chunk carrying status (with or without message)
    assert.strictEqual(
      streaming.streamErrorMessage({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }),
      'Quota exceeded',
    );
    assert.strictEqual(
      streaming.streamErrorMessage({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }),
      'RESOURCE_EXHAUSTED',
    );
    // OpenAI-style error object without a message/type/status is NOT treated as an error
    // (avoids aborting a normal chunk that carries a stray empty/code-only `error`).
    assert.strictEqual(streaming.streamErrorMessage({ error: { code: 'insufficient_quota' } }), null);
    assert.strictEqual(streaming.streamErrorMessage({ error: {} }), null);
    assert.strictEqual(streaming.streamErrorMessage({ choices: [{ delta: { content: 'hi' } }] }), null);
    assert.strictEqual(streaming.streamErrorMessage({ type: 'content_block_delta', delta: { text: 'x' } }), null);
    assert.strictEqual(streaming.streamErrorMessage({ error: null }), null);

    // ── parseSseBuffer: surface in-stream provider errors instead of swallowing them ──
    assert.throws(
      () =>
        streaming.parseSseBuffer(
          'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
          anthropicExtractor,
        ),
      /Overloaded/,
      'anthropic in-stream error must throw, not be swallowed as a non-JSON line',
    );
    assert.throws(
      () => streaming.parseSseBuffer('data: {"error":{"message":"Rate limit reached"}}\n\n', openAiExtractor),
      /Rate limit reached/,
      'openai-compatible in-stream error must throw',
    );
    assert.throws(
      () => streaming.parseSseBuffer('data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}\n\n', geminiExtractor),
      (err) => {
        assert.ok(err instanceof ProviderApiError, 'in-stream error throws ProviderApiError');
        assert.strictEqual(err.status, 429);
        assert.match(err.message, /RESOURCE_EXHAUSTED/);
        assert.ok(err.body.includes('"RESOURCE_EXHAUSTED"'));
        return true;
      },
      'gemini in-stream status-only error must preserve ProviderApiError status and body',
    );
    assert.throws(
      () =>
        streaming.parseSseBuffer(
          'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota"}}\n\n',
          geminiExtractor,
        ),
      (err) => {
        assert.ok(err instanceof ProviderApiError, 'in-stream 429 with message throws ProviderApiError');
        assert.strictEqual(err.status, 429);
        assert.strictEqual(err.message, 'You exceeded your current quota');
        assert.ok(err.body.includes('"RESOURCE_EXHAUSTED"'));
        return true;
      },
      'gemini in-stream 429 with message preserves numeric status and raw JSON body',
    );
    assert.throws(
      () =>
        streaming.parseSseBuffer(
          'data: {"error":{"code":403,"status":"PERMISSION_DENIED","message":"The caller does not have permission"}}\n\n',
          geminiExtractor,
        ),
      (err) => {
        assert.ok(err instanceof ProviderApiError, 'in-stream 403 with message throws ProviderApiError');
        assert.strictEqual(err.status, 403);
        assert.strictEqual(err.message, 'The caller does not have permission');
        assert.ok(err.body.includes('"PERMISSION_DENIED"'));
        return true;
      },
      'gemini in-stream 403 with message preserves numeric status and raw JSON body',
    );
    // Normal deltas through the same parse path still work.
    const okAfterError = streaming.parseSseBuffer(
      'data: {"choices":[{"delta":{"content":"fine"}}]}\n\n',
      openAiExtractor,
    );
    assert.deepStrictEqual(okAfterError.deltas, ['fine']);

    // ── streamingRequestUrl ──
    function trackedSignal() {
      const controller = new AbortController();
      const signal = controller.signal;
      let activeListeners = 0;
      const addEventListener = signal.addEventListener.bind(signal);
      const removeEventListener = signal.removeEventListener.bind(signal);
      signal.addEventListener = (type, listener, options) => {
        if (type === 'abort') activeListeners++;
        return addEventListener(type, listener, options);
      };
      signal.removeEventListener = (type, listener, options) => {
        if (type === 'abort') activeListeners--;
        return removeEventListener(type, listener, options);
      };
      return { controller, signal, activeListeners: () => activeListeners };
    }

    {
      const success = trackedSignal();
      const progress = [];
      const text = await streaming.streamingRequestUrl(
        async (params) => {
          assert.strictEqual(params.method, 'POST');
          assert.strictEqual(params.url, 'https://example.test');
          assert.strictEqual(params.body, '{"stream":true}');
          return {
            status: 200,
            json: null,
            text: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
          };
        },
        'https://example.test',
        {},
        { stream: true },
        streaming.deltaExtractorForFormat('openai-chat'),
        (p) => progress.push(p),
        success.signal,
        { streamingTimeoutMs: 1000 },
      );
      assert.strictEqual(text, 'ok');
      assert.deepStrictEqual(progress, [
        { accumulated: 'ok', done: false },
        { accumulated: 'ok', done: true },
      ]);
      assert.strictEqual(success.activeListeners(), 0, 'cleanup after success');
    }

    {
      const httpError = trackedSignal();
      await assert.rejects(
        () =>
          streaming.streamingRequestUrl(
            async () => ({ status: 500, json: null, text: 'bad' }),
            'https://example.test',
            {},
            {},
            streaming.deltaExtractorForFormat('openai-chat'),
            undefined,
            httpError.signal,
            { streamingTimeoutMs: 1000 },
          ),
        (err) => {
          assert.ok(err instanceof ProviderApiError, 'streaming HTTP >= 400 throws ProviderApiError');
          assert.strictEqual(err.status, 500);
          assert.strictEqual(err.body, 'bad');
          assert.match(err.message, /HTTP 500|API returned HTTP 500/);
          return true;
        },
      );
      assert.strictEqual(httpError.activeListeners(), 0, 'cleanup after HTTP error');
    }

    {
      const timeout = trackedSignal();
      const lateProgress = [];
      let resolveLateRequest;
      await assert.rejects(
        () =>
          streaming.streamingRequestUrl(
            async () =>
              new Promise((resolve) => {
                resolveLateRequest = resolve;
              }),
            'https://example.test',
            {},
            {},
            streaming.deltaExtractorForFormat('openai-chat'),
            (p) => lateProgress.push(p),
            timeout.signal,
            { streamingTimeoutMs: 1 },
          ),
        /Streaming timed out/,
      );
      resolveLateRequest({
        status: 200,
        json: null,
        text: 'data: {"choices":[{"delta":{"content":"too-late"}}]}\n\n',
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(lateProgress, [], 'late resolution after timeout must not emit onProgress');
      assert.strictEqual(timeout.activeListeners(), 0, 'cleanup after timeout');
    }

    {
      const preAborted = trackedSignal();
      preAborted.controller.abort();
      let called = false;
      await assert.rejects(
        () =>
          streaming.streamingRequestUrl(
            async () => {
              called = true;
              return { status: 200, json: null, text: '' };
            },
            'https://example.test',
            {},
            {},
            streaming.deltaExtractorForFormat('openai-chat'),
            undefined,
            preAborted.signal,
            { streamingTimeoutMs: 5000 },
          ),
        /abort/i,
      );
      assert.strictEqual(called, false, 'pre-aborted request is not started');
      assert.strictEqual(preAborted.activeListeners(), 0, 'cleanup on pre-aborted');
    }

    {
      const abortDuringRequest = trackedSignal();
      const lateProgress = [];
      let resolveAbortedRequest;
      await assert.rejects(
        () =>
          streaming.streamingRequestUrl(
            async () =>
              new Promise((resolve) => {
                resolveAbortedRequest = resolve;
                setTimeout(() => abortDuringRequest.controller.abort(), 1);
              }),
            'https://example.test',
            {},
            {},
            streaming.deltaExtractorForFormat('openai-chat'),
            (p) => lateProgress.push(p),
            abortDuringRequest.signal,
            { streamingTimeoutMs: 5000 },
          ),
        /abort/i,
      );
      resolveAbortedRequest({
        status: 200,
        json: null,
        text: 'data: {"choices":[{"delta":{"content":"after-abort"}}]}\n\n',
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(lateProgress, [], 'late resolution after abort must not emit onProgress');
      assert.strictEqual(abortDuringRequest.activeListeners(), 0, 'cleanup after mid-request abort');
    }

    {
      const requestFailure = trackedSignal();
      await assert.rejects(
        () =>
          streaming.streamingRequestUrl(
            async () => {
              throw new Error('network down');
            },
            'https://example.test',
            {},
            {},
            streaming.deltaExtractorForFormat('openai-chat'),
            undefined,
            requestFailure.signal,
            { streamingTimeoutMs: 1000 },
          ),
        /network down/,
      );
      assert.strictEqual(requestFailure.activeListeners(), 0, 'cleanup after transport failure');
    }

    console.log('direct streaming tests passed');
  } finally {
    cleanup();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

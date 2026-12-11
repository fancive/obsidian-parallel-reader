const { assert, t } = require('./test-setup');

const {
  GenerationJobAlreadyRunningError,
  GenerationJobCancelledError,
  GenerationJobManager,
  ProviderApiError,
  classifyGenerationError,
} = t;

async function testSingleFlightAndCleanup() {
  const manager = new GenerationJobManager();
  let release;
  const blocker = new Promise((resolve) => {
    release = resolve;
  });

  const first = manager.start('note.md', async (job) => {
    job.setPhase('reading');
    await blocker;
    job.setPhase('done');
    return 'ok';
  });

  assert.strictEqual(manager.isRunning('note.md'), true);
  assert.strictEqual(manager.get('note.md').phase, 'reading');
  await assert.rejects(() => manager.start('note.md', async () => 'duplicate'), GenerationJobAlreadyRunningError);

  release();
  assert.strictEqual(await first, 'ok');
  assert.strictEqual(manager.isRunning('note.md'), false);
  assert.strictEqual(manager.get('note.md'), null);
}

async function testGlobalConcurrencyLimit() {
  const manager = new GenerationJobManager(2); // max 2 concurrent
  const releases = [null, null, null, null];
  const blockers = releases.map(
    (_, i) =>
      new Promise((r) => {
        releases[i] = r;
      }),
  );
  const startedAt = [];

  const promises = ['a.md', 'b.md', 'c.md', 'd.md'].map((path, i) =>
    manager.start(path, async () => {
      startedAt.push(i);
      await blockers[i];
      return path;
    }),
  );

  // Let microtasks flush
  await new Promise((r) => setTimeout(r, 5));

  assert.strictEqual(manager.isRunning('a.md'), true, 'a is running');
  assert.strictEqual(manager.isRunning('b.md'), true, 'b is running');
  assert.strictEqual(manager.isRunning('c.md'), false, 'c is queued, not running yet');
  assert.strictEqual(manager.isRunning('d.md'), false, 'd is queued');
  assert.strictEqual(manager.isPending('c.md'), true, 'c is pending (queued)');
  assert.strictEqual(manager.waitingCount(), 2, 'two waiters queued');
  assert.deepStrictEqual(startedAt, [0, 1], 'only first 2 entered runner');

  // Release first -> c gets slot
  releases[0]();
  await promises[0];
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(manager.isRunning('c.md'), true, 'c promoted after a finishes');
  assert.strictEqual(manager.waitingCount(), 1, 'one waiter left');

  // Same-key dedup while queued: starting c again throws (without waiting)
  await assert.rejects(
    () => manager.start('d.md', async () => 'dup'),
    GenerationJobAlreadyRunningError,
    'same-key (queued) dedup throws',
  );

  releases[1]();
  releases[2]();
  releases[3]();
  await Promise.all(promises);
  assert.strictEqual(manager.waitingCount(), 0);
  assert.strictEqual(manager.isRunning('d.md'), false, 'all jobs settled');
}

async function testNoOverbookingDuringRelease() {
  // Regression for the microtask race: when a queued waiter is resolved by
  // releaseSlot(), a synchronous start() call must NOT slip past with the now-stale
  // jobs.size and bring concurrent runners above maxConcurrent.
  const manager = new GenerationJobManager(2);
  const releases = [null, null, null];
  const runnerEntered = [];
  const blockers = releases.map(
    (_, i) =>
      new Promise((r) => {
        releases[i] = r;
      }),
  );

  const a = manager.start('a.md', async () => {
    runnerEntered.push('a');
    await blockers[0];
    return 'a';
  });
  const b = manager.start('b.md', async () => {
    runnerEntered.push('b');
    await blockers[1];
    return 'b';
  });
  // c is queued (slot full); c will block too so we can observe state during transitions.
  const c = manager.start('c.md', async () => {
    runnerEntered.push('c');
    await blockers[2];
    return 'c';
  });

  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(manager.waitingCount(), 1, 'c is queued');
  assert.deepStrictEqual(runnerEntered, ['a', 'b'], 'only 2 runners entered');

  // Release a → c's waiter resolves and continuation queued. c will run and block.
  releases[0]();
  await a;
  await new Promise((r) => setTimeout(r, 5));
  // After a settles + microtasks: c is now in jobs (b + c running), runnerEntered = a,b,c
  assert.deepStrictEqual(runnerEntered, ['a', 'b', 'c'], 'c promoted after a finished');

  // Now slots are full again (b + c). New start('d.md') MUST queue, not jump in.
  const d = manager.start('d.md', async () => {
    runnerEntered.push('d');
    return 'd';
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(manager.waitingCount(), 1, 'd queued because b+c are running');
  assert.deepStrictEqual(runnerEntered, ['a', 'b', 'c'], 'd not entered while b+c running');

  releases[1]();
  releases[2]();
  await Promise.all([b, c, d]);
  assert.ok(runnerEntered.includes('d'), 'd entered eventually');
  assert.strictEqual(manager.waitingCount(), 0);
}

async function testCancelAllWaiters() {
  const manager = new GenerationJobManager(1);
  let release;
  const blocker = new Promise((r) => {
    release = r;
  });

  const running = manager.start('first.md', async () => {
    await blocker;
    return 'first';
  });

  // queued: should be cancellable
  const queued1 = manager.start('q1.md', async () => 'q1');
  const queued2 = manager.start('q2.md', async () => 'q2');

  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(manager.waitingCount(), 2, 'two queued');

  const drained = manager.cancelAllWaiters();
  assert.strictEqual(drained, 2, 'cancelAllWaiters returns drained count');
  await assert.rejects(queued1, GenerationJobCancelledError, 'q1 rejects with cancelled');
  await assert.rejects(queued2, GenerationJobCancelledError, 'q2 rejects with cancelled');

  release();
  assert.strictEqual(await running, 'first', 'running job still completes');
  assert.strictEqual(manager.waitingCount(), 0);
}

async function testCancelAll() {
  const manager = new GenerationJobManager(1);
  let release;
  const blocker = new Promise((r) => {
    release = r;
  });
  let runningCancelHook = false;

  const running = manager.start('run.md', async (job) => {
    job.onCancel(() => {
      runningCancelHook = true;
    });
    await blocker;
    job.throwIfCancelled();
    return 'run';
  });
  const queued = manager.start('q.md', async () => 'q');

  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(manager.isRunning('run.md'), true, 'one running');
  assert.strictEqual(manager.waitingCount(), 1, 'one queued');

  const cancelled = manager.cancelAll();
  assert.strictEqual(cancelled, 2, 'cancelAll cancels the running job and drains the queued waiter');
  assert.strictEqual(runningCancelHook, true, 'running job cancel handler fired (aborts in-flight HTTP/CLI)');

  release();
  await assert.rejects(running, GenerationJobCancelledError, 'cancelled running job rejects');
  await assert.rejects(queued, GenerationJobCancelledError, 'queued job rejects');
  assert.strictEqual(manager.waitingCount(), 0);
}

async function testCancelSignalsRunnerAndCleansUp() {
  const manager = new GenerationJobManager();
  let cancelHookCalled = false;

  const running = manager.start('cancel.md', async (job) => {
    job.onCancel(() => {
      cancelHookCalled = true;
    });
    await Promise.resolve();
    job.throwIfCancelled();
    return 'should-not-complete';
  });

  assert.strictEqual(manager.cancel('cancel.md'), true);
  await assert.rejects(running, GenerationJobCancelledError);
  assert.strictEqual(cancelHookCalled, true);
  assert.strictEqual(manager.isRunning('cancel.md'), false);
  assert.strictEqual(manager.cancel('cancel.md'), false);
}

function testErrorClassification() {
  assert.strictEqual(classifyGenerationError(new Error('API key 未设置')), 'auth');
  assert.strictEqual(classifyGenerationError(new Error('API_KEY_INVALID')), 'auth');
  assert.strictEqual(classifyGenerationError(new Error('PERMISSION_DENIED: key restricted')), 'auth');
  assert.strictEqual(classifyGenerationError(new Error('UNAUTHENTICATED')), 'auth');
  assert.strictEqual(classifyGenerationError(new ProviderApiError('localized auth error', 401, 'bad key')), 'auth');
  assert.strictEqual(classifyGenerationError(new ProviderApiError('localized forbidden', 403, 'denied')), 'auth');
  assert.strictEqual(classifyGenerationError(new Error('CLI 超时 (120000ms)')), 'timeout');
  assert.strictEqual(classifyGenerationError(new Error('OpenAI API 429: rate limit')), 'rate-limit');
  assert.strictEqual(classifyGenerationError(new Error('RESOURCE_EXHAUSTED')), 'rate-limit');
  assert.strictEqual(classifyGenerationError(new Error('Quota exceeded for quota metric')), 'rate-limit');
  assert.strictEqual(classifyGenerationError(new ProviderApiError('localized throttle', 429, '')), 'rate-limit');
  assert.strictEqual(
    classifyGenerationError(new Error('request to https://api failed, reason: ECONNREFUSED')),
    'network',
  );
  assert.strictEqual(classifyGenerationError(new Error('Failed to fetch')), 'network');
  assert.strictEqual(classifyGenerationError(new Error('getaddrinfo ENOTFOUND api.openai.com')), 'network');
  assert.strictEqual(classifyGenerationError(new Error('LLM 返回非 JSON')), 'schema');
  assert.strictEqual(
    classifyGenerationError(new ProviderApiError('invalid json_schema payload', 404, 'schema')),
    'schema',
    'schema classification takes precedence over 404 config',
  );
  assert.strictEqual(classifyGenerationError(new Error('Model 未设置')), 'config');
  assert.strictEqual(classifyGenerationError(new Error('Model is not set')), 'config');
  assert.strictEqual(classifyGenerationError(new Error('HTTP 404: NOT_FOUND')), 'config');
  assert.strictEqual(
    classifyGenerationError(new Error('models/gemini-3-pro-preview is not found for API version v1beta')),
    'config',
  );
  assert.strictEqual(classifyGenerationError(new ProviderApiError('localized missing', 404, 'NOT_FOUND')), 'config');
  assert.strictEqual(
    classifyGenerationError(new ProviderApiError('localized missing', 404, 'NOT_FOUND tenant 14031')),
    'config',
    '404 error containing substring 403 inside 14031 must classify as config, not auth',
  );
  assert.strictEqual(
    classifyGenerationError(new Error('request failed for id 14290')),
    'unknown',
    'substring 429 inside 14290 must not false-match rate-limit',
  );
  assert.strictEqual(
    classifyGenerationError(new Error('You exceeded your current quota, please check your plan')),
    'rate-limit',
    'Google exceeded-quota phrasing classifies as rate-limit even without 429/RESOURCE_EXHAUSTED',
  );
  {
    const geminiExtractor = t.deltaExtractorForFormat('google-generative-ai');
    let sseRateLimitErr = null;
    try {
      t.parseSseBuffer(
        'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota, please check your plan"}}\n\n',
        geminiExtractor,
      );
    } catch (e) {
      sseRateLimitErr = e;
    }
    assert.ok(sseRateLimitErr instanceof ProviderApiError);
    assert.strictEqual(classifyGenerationError(sseRateLimitErr), 'rate-limit');

    let ssePermDeniedErr = null;
    try {
      t.parseSseBuffer(
        'data: {"error":{"code":403,"status":"PERMISSION_DENIED","message":"The caller does not have permission"}}\n\n',
        geminiExtractor,
      );
    } catch (e) {
      ssePermDeniedErr = e;
    }
    assert.ok(ssePermDeniedErr instanceof ProviderApiError);
    assert.strictEqual(classifyGenerationError(ssePermDeniedErr), 'auth');
  }
  assert.strictEqual(
    classifyGenerationError(
      new ProviderApiError(
        `Google Gemini API returned HTTP 400: ${'x'.repeat(500)}`,
        400,
        `${'x'.repeat(600)} {"reason":"API_KEY_INVALID"}`,
      ),
    ),
    'auth',
    'ProviderApiError body beyond 500-char excerpt is inspected for API_KEY_INVALID',
  );
  assert.strictEqual(classifyGenerationError(new Error('something else')), 'unknown');
}

(async () => {
  await testSingleFlightAndCleanup();
  await testGlobalConcurrencyLimit();
  await testNoOverbookingDuringRelease();
  await testCancelAllWaiters();
  await testCancelAll();
  await testCancelSignalsRunnerAndCleansUp();
  testErrorClassification();
  console.log('generation job manager tests passed');
})();

const test = require("node:test");
const assert = require("node:assert/strict");

const loadOpenAI = () => import("../../src/services/ai/inferenceProviders/openai.ts");
const loadGemini = () => import("../../src/services/ai/inferenceProviders/gemini.ts");

const providerContext = {
  getApiKey: async () => "test-key",
  getSystemPrompt: () => "Clean the transcript",
  getCustomDictionary: () => [],
  getPreferredLanguage: () => "en",
  getUiLanguage: () => "en",
  callChatCompletionsApi: async () => {
    throw new Error("Unexpected chat completions delegation");
  },
  calculateMaxTokens: () => 4096,
};

// A fetch that hangs until the request's AbortSignal fires, then rejects with an
// AbortError — the same shape the native fetch produces when its `signal`
// aborts. The provider's catch must classify this as "cancelled" (external
// signal aborted) vs "timeout" (the provider's own timeout controller fired).
function hangingFetchOnAbort() {
  return async (_input, init = {}) => {
    const signal = init.signal;
    return new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        },
        { once: true }
      );
    });
  };
}

// ---------------------------------------------------------------------------
// OpenAI provider
// ---------------------------------------------------------------------------

test("OpenAI: aborting the external signal rejects with 'Request cancelled' (499), not a timeout", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // The /models probe uses its own controller (no external signal); return 404
  // so the provider moves on to the POST, which hangs until the signal fires.
  globalThis.fetch = async (input, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") {
      return new Response(JSON.stringify({ error: { message: "no models" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return hangingFetchOnAbort()(input, init);
  };

  const { openaiProvider } = await loadOpenAI();

  const externalController = new AbortController();
  const callPromise = openaiProvider.call({
    text: "raw transcript",
    model: "cleanup-model",
    agentName: null,
    config: {
      provider: "custom",
      baseUrl: "https://abort-openai.example/v1",
      customApiKey: "test-key",
      systemPrompt: "Clean the transcript",
    },
    ctx: providerContext,
    signal: externalController.signal,
  });

  // Yield so the /models probe + the POST fetch start before we abort.
  await new Promise((r) => setImmediate(r));
  externalController.abort();

  await assert.rejects(
    callPromise,
    (error) => {
      assert.equal(error.message, "Request cancelled");
      assert.equal(error.status, 499);
      // Must NOT be the timeout error.
      assert.notEqual(error.code, "LLM_REQUEST_TIMEOUT");
      return true;
    }
  );
});

test("OpenAI: a non-aborted call resolves normally", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (input, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") {
      return new Response(JSON.stringify({ error: { message: "no models" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "Cleaned transcript" }],
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const { openaiProvider } = await loadOpenAI();
  const result = await openaiProvider.call({
    text: "raw transcript",
    model: "cleanup-model",
    agentName: null,
    config: {
      provider: "custom",
      baseUrl: "https://resolve-openai.example/v1",
      customApiKey: "test-key",
      systemPrompt: "Clean the transcript",
    },
    ctx: providerContext,
    // signal is undefined — the call must still work (filter(Boolean) drops it).
  });

  assert.equal(result, "Cleaned transcript");
});

// ---------------------------------------------------------------------------
// Gemini provider
// ---------------------------------------------------------------------------

test("Gemini: aborting the external signal rejects with 'Request cancelled' (499), not a timeout", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = hangingFetchOnAbort();

  const { geminiProvider } = await loadGemini();

  const externalController = new AbortController();
  const callPromise = geminiProvider.call({
    text: "raw transcript",
    model: "gemini-2.5-flash",
    agentName: null,
    config: { systemPrompt: "Clean the transcript" },
    ctx: providerContext,
    signal: externalController.signal,
  });

  // Yield so the POST fetch starts before we abort.
  await new Promise((r) => setImmediate(r));
  externalController.abort();

  await assert.rejects(
    callPromise,
    (error) => {
      assert.equal(error.message, "Request cancelled");
      assert.equal(error.status, 499);
      assert.notEqual(error.code, "LLM_REQUEST_TIMEOUT");
      return true;
    }
  );
});

test("Gemini: a non-aborted call resolves normally", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "Cleaned transcript" }] },
            finishReason: "STOP",
            index: 0,
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );

  const { geminiProvider } = await loadGemini();
  const result = await geminiProvider.call({
    text: "raw transcript",
    model: "gemini-2.5-flash",
    agentName: null,
    config: { systemPrompt: "Clean the transcript" },
    ctx: providerContext,
  });

  assert.equal(result, "Cleaned transcript");
});

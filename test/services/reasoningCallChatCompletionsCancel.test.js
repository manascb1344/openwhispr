const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// A mock lan provider that delegates to ctx.callChatCompletionsApi, mirroring the
// real lan.ts. This exercises the shared callChatCompletionsApi path used by lan,
// groq, corti, and custom BYOK routes — the signal/registry lives in the shared
// method, so testing lan covers all four.
const MOCK_REGISTRY_MODULE = `
const lanProvider = {
  id: "lan",
  async call({ text, model, agentName, config, ctx }) {
    const endpoint = "http://127.0.0.1:9999/v1/chat/completions";
    const apiKey = "";
    const resolvedModel = model?.trim() || "default";
    return await ctx.callChatCompletionsApi(
      endpoint,
      apiKey,
      resolvedModel,
      text,
      agentName,
      config,
      "LAN"
    );
  },
};

export const PROVIDER_REGISTRY = Object.freeze({ lan: lanProvider });
`;

async function loadReasoningService(t, { fetchImpl } = {}) {
  installBrowserGlobals(t, {});

  // Install a mock fetch that the test controls.
  const originalFetch = globalThis.fetch;
  if (fetchImpl) {
    globalThis.fetch = fetchImpl;
  }
  t.after(() => {
    if (originalFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = originalFetch;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-callchat-cancel-test-",
    mockModules: {
      "/ai/inferenceProviders": MOCK_REGISTRY_MODULE,
    },
  });
  const reasoningService = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.10.0", policy: null });
  t.after(() => reasoningService.destroy());
  return reasoningService;
}

function makeLanConfig(requestId) {
  return {
    lanUrl: "http://127.0.0.1:9999/v1",
    requestId,
  };
}

// A mock fetch that captures the abort signal and hangs until it fires.
function makeHangingFetch() {
  let capturedSignal;
  const fetchImpl = async (url, options) => {
    capturedSignal = options.signal;
    return new Promise((_, reject) => {
      capturedSignal.addEventListener(
        "abort",
        () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        },
        { once: true }
      );
    });
  };
  return {
    fetchImpl,
    getSignal: () => capturedSignal,
  };
}

test("cancelRequest aborts the in-flight fetch of a callChatCompletionsApi route", async (t) => {
  const { fetchImpl, getSignal } = makeHangingFetch();
  const reasoningService = await loadReasoningService(t, { fetchImpl });

  const runId = "run-cancel-fetch-1";
  const req = reasoningService.processText("hello world", "", null, makeLanConfig(runId));

  // Yield so the fetch is dispatched and the signal is captured.
  await new Promise((r) => setImmediate(r));
  const signal = getSignal();
  assert.ok(signal, "fetch was called with a signal");
  assert.equal(signal.aborted, false, "signal not yet aborted before cancel");

  // Cancel the in-flight request.
  reasoningService.cancelRequest(runId);

  // The fetch signal should now be aborted.
  assert.equal(getSignal().aborted, true, "cancelRequest aborted the fetch signal");

  // The request should reject with a non-retryable 499 "Request cancelled".
  await assert.rejects(req, (err) => {
    assert.equal(err.status, 499, "error is a non-retryable 499");
    assert.equal(err.message, "Request cancelled");
    return true;
  });
});

test("cancelRequest on one callChatCompletionsApi route does not abort a concurrent route", async (t) => {
  const { fetchImpl, getSignal } = makeHangingFetch();
  const reasoningService = await loadReasoningService(t, { fetchImpl });

  const req1 = reasoningService.processText("text one", "", null, makeLanConfig("run-concurrent-1"));
  const req2 = reasoningService.processText("text two", "", null, makeLanConfig("run-concurrent-2"));

  // Yield so both fetches are dispatched.
  await new Promise((r) => setImmediate(r));

  // Cancel only req-1.
  reasoningService.cancelRequest("run-concurrent-1");

  // req-1 should reject with 499.
  await assert.rejects(req1, { status: 499 });

  // req-2 should still be pending (its signal not aborted).
  let req2Settled = false;
  req2.catch(() => {
    req2Settled = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(req2Settled, false, "req-2 should not be aborted when only req-1 is cancelled");

  // Clean up req-2.
  reasoningService.cancelRequest("run-concurrent-2");
  await assert.rejects(req2, { status: 499 });
});

test("a callChatCompletionsApi route without requestId still resolves normally", async (t) => {
  // A fetch that returns a valid chat completions response.
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [
        {
          message: { content: "Summary text" },
          finish_reason: "stop",
        },
      ],
      usage: { total_tokens: 10 },
    }),
    text: async () => "",
  });

  const reasoningService = await loadReasoningService(t, { fetchImpl });

  // No requestId — the map is never touched, and cancelRequest is a no-op.
  const result = await reasoningService.processText("hello", "", null, {
    lanUrl: "http://127.0.0.1:9999/v1",
  });

  assert.equal(result, "Summary text");
  assert.doesNotThrow(() => reasoningService.cancelRequest("never-registered"));
});

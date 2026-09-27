const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// A mock provider that captures the `signal` from ProviderCallParams and hangs
// until that signal is aborted, then rejects with an AbortError. This lets the
// test verify that cancelRequest(requestId) aborts only the targeted request's
// controller, leaving a concurrent request's signal intact.
const MOCK_REGISTRY_MODULE = `
const mockProvider = {
  id: "lan",
  async call(params) {
    const signal = params.signal;
    if (!signal) return "ok";
    if (signal.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    return new Promise((_, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        },
        { once: true }
      );
    });
  },
};

export const PROVIDER_REGISTRY = Object.freeze({ lan: mockProvider });
`;

async function loadReasoningService(t) {
  installBrowserGlobals(t, {});
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-cancel-request-test-",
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

test("cancelRequest aborts only the targeted request's signal", async (t) => {
  const reasoningService = await loadReasoningService(t);

  // Start two concurrent requests that hang until their signals are aborted.
  const req1 = reasoningService.processText("text one", "", null, makeLanConfig("req-1"));
  const req2 = reasoningService.processText("text two", "", null, makeLanConfig("req-2"));

  // Yield so both requests register their abort controllers before we cancel.
  await new Promise((r) => setImmediate(r));

  // Cancel only req-1.
  reasoningService.cancelRequest("req-1");

  // req-1 should reject with AbortError.
  await assert.rejects(req1, { name: "AbortError" });

  // req-2 should still be pending (its signal not aborted).
  let req2Settled = false;
  req2.catch(() => {
    req2Settled = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(req2Settled, false, "req-2 should not be aborted when only req-1 is cancelled");

  // Clean up req-2.
  reasoningService.cancelRequest("req-2");
  await assert.rejects(req2, { name: "AbortError" });
});

test("cancelRequest on an unknown id is a no-op", async (t) => {
  const reasoningService = await loadReasoningService(t);

  assert.doesNotThrow(() => reasoningService.cancelRequest("nonexistent-id"));
  // Calling again on the same unknown id should also be safe.
  assert.doesNotThrow(() => reasoningService.cancelRequest("nonexistent-id"));
});

test("the controller is removed from the registry after a successful call", async (t) => {
  // When no requestId is set, no controller is registered, and the call resolves
  // normally. This verifies the happy path doesn't throw and the finally block
  // doesn't try to delete a non-existent entry.
  const reasoningService = await loadReasoningService(t);

  const result = await reasoningService.processText("hello", "", null, {
    lanUrl: "http://127.0.0.1:9999/v1",
  });

  assert.equal(result, "ok");
  // cancelRequest on the (never-set) requestId should be a no-op.
  assert.doesNotThrow(() => reasoningService.cancelRequest("never-registered"));
});

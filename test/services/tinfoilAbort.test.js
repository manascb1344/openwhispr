const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// tinfoil@1.1.8 re-exports the OpenAI SDK, whose RequestOptions carries
// `signal?: AbortSignal | undefined | null`. The provider threads the signal
// through so an already-cancelled run short-circuits (APIUserAbortError before
// the request is sent) and an abort during a failed request is classified as a
// client cancel (499), never retried by withRetry.

async function loadProvider(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-tinfoil-abort-test-",
    mockModules: {
      "/tinfoilClient": `
        export const getTinfoilChatClient = async () => ({
          chat: { completions: { create: async (body, options) => globalThis.__tinfoilCreate(body, options) } },
        });
      `,
    },
  });
  t.after(() => {
    delete globalThis.__tinfoilCreate;
  });
  const { tinfoilProvider } = await vite.ssrLoadModule(
    "/services/ai/inferenceProviders/tinfoil.ts"
  );
  return tinfoilProvider;
}

const ctx = {
  getApiKey: async () => "test-key",
  getSystemPrompt: () => "Clean the transcript",
  calculateMaxTokens: () => 4096,
};

// Mirrors the SDK's real behavior: the OpenAI client wires the passed signal
// to its request and rejects an aborted request with an error named
// APIUserAbortError (no HTTP status).
function abortRejectingCreate() {
  return (body, options) =>
    new Promise((resolve, reject) => {
      const rejectAbort = () =>
        reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
      if (options?.signal?.aborted) {
        rejectAbort();
        return;
      }
      options?.signal?.addEventListener("abort", rejectAbort, { once: true });
    });
}

test("a cancelled Tinfoil request rejects with a client-cancel error (not retried)", async (t) => {
  const tinfoilProvider = await loadProvider(t);
  const controller = new AbortController();
  globalThis.__tinfoilCreate = abortRejectingCreate();

  const callPromise = tinfoilProvider.call({
    text: "raw dictation",
    model: "gpt-oss-120b",
    agentName: null,
    config: {},
    ctx,
    signal: controller.signal,
  });
  controller.abort();

  await assert.rejects(callPromise, (error) => {
    assert.equal(error.message, "Request cancelled");
    assert.equal(error.status, 499);
    return true;
  });
});

test("an already-aborted signal never sends the Tinfoil request", async (t) => {
  const tinfoilProvider = await loadProvider(t);
  const controller = new AbortController();
  controller.abort();
  globalThis.__tinfoilCreate = abortRejectingCreate();

  await assert.rejects(
    tinfoilProvider.call({
      text: "raw dictation",
      model: "gpt-oss-120b",
      agentName: null,
      config: {},
      ctx,
      signal: controller.signal,
    }),
    (error) => error.status === 499
  );
});

test("Tinfoil request options carry the abort signal alongside timeout and maxRetries", async (t) => {
  const tinfoilProvider = await loadProvider(t);
  const controller = new AbortController();
  let capturedOptions;
  globalThis.__tinfoilCreate = (body, options) => {
    capturedOptions = options;
    return Promise.resolve({
      choices: [{ message: { content: "finished fine", finish_reason: "stop" } }],
    });
  };

  const result = await tinfoilProvider.call({
    text: "raw dictation",
    model: "gpt-oss-120b",
    agentName: null,
    config: {},
    ctx,
    signal: controller.signal,
  });

  assert.equal(result, "finished fine");
  assert.equal(capturedOptions.signal, controller.signal);
  assert.equal(capturedOptions.maxRetries, 0);
  assert.equal(typeof capturedOptions.timeout, "number");
  assert.ok(capturedOptions.timeout > 0);
});

test("Tinfoil call without a signal still resolves (signal is optional)", async (t) => {
  const tinfoilProvider = await loadProvider(t);
  let capturedOptions;
  globalThis.__tinfoilCreate = (body, options) => {
    capturedOptions = options;
    return Promise.resolve({
      choices: [{ message: { content: "no signal needed", finish_reason: "stop" } }],
    });
  };

  const result = await tinfoilProvider.call({
    text: "raw dictation",
    model: "gpt-oss-120b",
    agentName: null,
    config: {},
    ctx,
  });

  assert.equal(result, "no signal needed");
  assert.equal(capturedOptions.signal, undefined);
  assert.equal(capturedOptions.maxRetries, 0);
});

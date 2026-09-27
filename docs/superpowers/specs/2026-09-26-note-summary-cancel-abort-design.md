# Note summary cancel-abort design

Date: 2026-09-26
Branch: `feat/2258-note-summary-cancel-abort`

## Outcome and boundary

Make the Cancel button on a note's "Generate AI Summary" actually stop the inference on every provider route, not just the local llama-server route. Today the button (`src/components/notes/ActionProcessingOverlay.tsx:112-122`) only true-aborts local runs; every other route lets the request finish and discards the result. A self-hosted model on a weak remote GPU can run minutes, so discard-later is not a cancel.

The discard-everything, save-nothing behavior on cancel is preserved. This work adds real abort; it does not add partial saves, queuing, or a second surface.

## Decision

Thread one `AbortSignal` through the shared provider interface and key it to the `requestId` (`runId`) the store already tracks for local cancellation. This is the same abort-in-flight-vs-discard-later principle established for Bedrock cleanup: "Cancellation must abort in-flight [...] rather than merely discarding the eventual renderer result" (`docs/superpowers/specs/2026-09-01-bedrock-error-handling-review-fixes-design.md:28`).

**Registry.** Add `signal?: AbortSignal` to `ProviderCallParams` (`src/services/ai/inferenceProviders/types.ts:26-32`). On `ReasoningService`, add `private requestAbortControllers = new Map<string, AbortController>()`. In `processText` (`src/services/ReasoningService.ts:455-545`), when `dispatchConfig.requestId` is set, create a controller, store it keyed by `requestId`, and pass `signal` into the call. Add a `finally` block after the existing `catch` at `:544` so the controller is deleted on every path (success returns at `:536` and would otherwise leak it). Public `cancelRequest(requestId)` aborts and deletes the mapped controller; it no-ops on an unknown id.

**Store wiring.** `cancelAction` (`src/stores/actionProcessingStore.ts:519-530`) keeps its existing `cancelLocalReasoning(runId)` call and adds `reasoningService.cancelRequest(runId)` for all routes. The existing `isCancelled()` guards (`:471`, `:479`, `:500`) already swallow the aborted promise and persist nothing, so no new store state machine is needed. `generateNoteTitle` shares `requestId: runId` so the title sub-step is killed too (its `Pick<ReasoningConfig>` type at `generateTitle.ts:12` must be widened to include `requestId`).

**Provider abort matrix.** One signal, three transport shapes:

| Route | Abort transport |
| --- | --- |
| local (llama-server) | existing `cancelLocalReasoning(runId)` |
| lan / groq / corti / custom BYOK | per-attempt controller in `callChatCompletionsApi` (`:283-453`) registered in `requestAbortControllers` keyed by `requestId` |
| openai / gemini | `AbortSignal.any([signal, controller.signal])` combined with the timeout controller; catch classifies abort as "cancelled" (499) vs timeout |
| anthropic / openwhispr cloud / enterprise | requestId-scoped cancel IPC, mirroring `_cloudReasonRequests` (`ipcHandlers.js:9359`) and `agentStreamRequestRegistry`; new `anthropic-reasoning-cancel`, `cloud-reason-cancel-request`, `enterprise-reasoning-cancel-request` |
| tinfoil | timeout-only if the SDK accepts no `AbortSignal`; documented in code |

`cancelRequest` never calls `cancelAllRequests()` (`:989-998`): that would kill unrelated dictation and chat work, which the existing comment at `:984-988` is explicit about.

**UX.** The overlay shows the resolved model and provider while summarising ("Summarising with {model} via {provider}"), resolved once at run start via `selectResolvedNoteFormatting`, not on each render. The summary callout stays visible while processing (relax the `!isProcessingAction` gate at `src/components/notes/shared.ts:94`), rendering a spinner and a Cancel the Generate button swaps into. After cancel, a brief non-error "Summary cancelled, nothing saved" line holds for ~1.5s before clearing.

The reporter's confusion was a misconfigured self-hosted model: the `noteFormatting` scope resolved to a different model than chat, so a summary run took ~5 minutes with no visible cancel, and the only escape was force-quitting the app. The model/provider line makes the misconfiguration legible; the in-place cancel removes the force-quit.

## Why this approach

| Option | Assessment |
| --- | --- |
| Per-`requestId` AbortSignal on the shared interface | Selected. One mechanism stops local, cloud, self-hosted, and enterprise routes alike; reuses the `runId` the store already tracks; matches the Bedrock abort precedent. Each provider change is small. |
| Sender-wide `cancelAllRequests` for summaries | Rejected: kills unrelated dictation/chat work sharing the service; the existing comment forbids it. |
| Keep discard-later, add only UX | Rejected: a self-hosted run holds the GPU for minutes; discard-later is not a cancel. |
| New per-provider cancel surfaces | Rejected: duplicates the registry 11 times; the shared signal reaches every provider through one seam. |

## Constraints

- No global cancel reachable after navigating away from the note (deferred).
- No partial summary saved on cancel; discard-everything is preserved.
- No queuing or auto-retry for a second concurrent summary or `LOCAL_MODEL_BUSY`.
- No changes to chat, assistant, or dictation cancellation paths (those already work).
- No new native helpers, binaries, or mobile changes.
- `processTextStreaming` keeps its own `streamAbortController` (`:553-561`); this work touches single-shot `processText` only.

## Validation and acceptance

- `npm run typecheck`, `npm test`, `npm run i18n:check` all green.
- New `ReasoningService.cancelRequest` unit test: two requests with distinct requestIds; cancel one; assert that request's fetch signal aborted and the other's stays active; cancel on an unknown id is a no-op.
- Extended `test/stores/actionProcessingChunked.test.js`: a cloud/self-hosted route cancel now calls `reasoningService.cancelRequest(runId)` and the mock fetch signal aborts (the existing local-only assertion at `:198-222` is preserved).
- Extended `test/components/actionProcessingOverlayRemount.test.js`: model/provider line renders in processing, absent in success/idle.
- New component test (mirroring `noteEditorSummaryDeletion.test.js`): callout shows spinner + Cancel while processing, returns to Generate after success, shows the cancelled line after cancel.
- Regression pins green: `openaiRealtimeStreaming`, `tinfoilRealtimeStreaming`, `realtimeTokenProviders` (provider wire bodies unchanged).
- Concurrent-cancel test for IPC-backed providers: cancel one anthropic/cloud/enterprise request, assert a concurrent one is not aborted.

## Evidence

- Issue #2258: cancel today only discards on every non-local route; reporter force-quit after a ~5 min self-hosted run.
- Bedrock abort precedent: `docs/superpowers/specs/2026-09-01-bedrock-error-handling-review-fixes-design.md:28`.
- Existing local-cancel pattern to mirror: `ReasoningService.ts:116`, `:989-998` (`activeRequestControllers` + `cancelAllRequests`), `cancelLocalReasoning`.
- IPC registry pattern to mirror: `agentStreamRequestRegistry.js:26-53`, `_cloudReasonRequests` at `ipcHandlers.js:9359`.
- Review receipts: Momus OKAY; Oracle found 3 blocking issues, all patched into the plan. B1/B2: the cloud-reason (`:9358`) and enterprise (`:4825`) handlers generate their own `requestId`, so the per-requestId cancel IPC would no-op unless the handler uses `opts.requestId || crypto.randomUUID()`. B3: `processText` had no `finally`, so the controller would leak on every successful call; a `finally` at `:544` is required.

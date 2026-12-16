import { expect, test } from "bun:test";
import type { TelemetrySettings } from "contracts/telemetry/settings";

import type { SettledGeneration } from "gateway/completions";
import { canonicalJson } from "./canonical";
import { createCapture, type CaptureSink } from "./capture";
import type { CapturedRequest } from "./ingest";

const settings = (overrides: Partial<TelemetrySettings> = {}): TelemetrySettings => ({
  enabled: true,
  recordInputs: true,
  recordOutputs: true,
  recordChatroomContent: false,
  ...overrides,
});

function captureWith(sink: CaptureSink) {
  return createCapture({
    sink,
    hasher: () => ({
      blob: async (kind, canonical) => `blob:${kind}:${canonical.length}`,
      node: async (parent, message) => `node:${parent ?? "root"}>${message}`,
    }),
  });
}

const generation: SettledGeneration = {
  kind: "completion",
  usage: {
    prompt_tokens: 3,
    completion_tokens: 2,
    completion_tokens_details: { reasoning_tokens: null },
    prompt_tokens_details: { cached_tokens: null, written_cache_tokens: null },
  },
  genTime: 5,
  ttft: 3,
};

test("a Responses payload captures as opaque params/output blobs with attempts and no nodes", async () => {
  let captured: CapturedRequest | undefined;
  const sink: CaptureSink = async ({ captured: request }) => {
    captured = request;
  };
  const rawBody = {
    model: "m",
    input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
    stream: false,
  };
  const payload = {
    id: "resp_1",
    object: "response",
    status: "completed",
    model: "m",
    output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }],
  };
  const handle = captureWith(sink)({
    workspaceId: "ws",
    apiKeyId: "key-1",
    capture: { settings: settings(), userId: "user-1" },
    requestId: "gen-1",
    protocol: "openai-responses",
    rawBody,
    session: Promise.resolve(undefined),
    model: "m",
    stream: false,
    startedAt: 1000,
  });
  handle.attempt({
    provider: "p1",
    providerModel: "up-1",
    startedAt: 1000,
    durationMs: 4,
    outcome: "error",
    status: 429,
    errorKind: "http",
    message: "slow down",
  });
  handle.attempt({
    provider: "p2",
    providerModel: "up-2",
    startedAt: 1005,
    durationMs: 6,
    outcome: "ok",
  });
  handle.outputPayload(payload);
  handle.recordGeneration({ ...generation, genId: "upstream-id", finishReason: "tool_calls" });
  await handle.finish({ status: "ok" });

  expect(captured).toBeDefined();
  if (!captured) return;
  // The whole request body is the params blob; nothing is decomposed into message nodes.
  expect(captured.params.canonical).toBe(canonicalJson(rawBody));
  expect(captured.messages).toEqual([]);
  expect(captured.nodeHashes).toEqual([]);
  expect(captured.tools).toEqual([]);
  // The whole response is the output blob, fingerprinted and (with the flag on) sealed.
  expect(captured.output?.blob.canonical).toBe(canonicalJson(payload));
  expect(captured.output?.nodeHash).toBeDefined();
  // Attempts, usage and provider attribution survive exactly as for Chat Completions.
  expect(captured.attempts.map((attempt) => attempt.provider)).toEqual(["p1", "p2"]);
  expect(captured.provider).toBe("p2");
  expect(captured.providerGenerationId).toBe("upstream-id");
  expect(captured.finishReason).toBe("tool_calls");
  expect(captured.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  expect(captured.status).toBe("ok");
});

test("record flags gate the opaque payload content on non-Chat-Completions surfaces", async () => {
  const capturedRequests: CapturedRequest[] = [];
  const sink: CaptureSink = async ({ captured: request }) => {
    capturedRequests.push(request);
  };
  const capture = captureWith(sink);
  const start = (recordInputs: boolean, recordOutputs: boolean) =>
    capture({
      workspaceId: "ws",
      capture: {
        settings: settings({ recordInputs, recordOutputs }),
        userId: "user-1",
      },
      requestId: `gen-${recordInputs}-${recordOutputs}`,
      protocol: "anthropic-messages",
      rawBody: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 8 },
      session: Promise.resolve(undefined),
      model: "m",
      stream: false,
      startedAt: 1000,
    });

  const noInput = start(false, true);
  noInput.outputPayload({ id: "msg_1", type: "message", content: [] });
  await noInput.finish({ status: "ok" });

  const noOutput = start(true, false);
  noOutput.outputPayload({ id: "msg_2", type: "message", content: [] });
  await noOutput.finish({ status: "ok" });

  expect(capturedRequests).toHaveLength(2);
  expect(capturedRequests[0]?.params.canonical).toBeUndefined();
  expect(capturedRequests[0]?.providerGenerationId).toBeUndefined();
  expect(capturedRequests[0]?.output?.blob.canonical).toBeDefined();
  expect(capturedRequests[1]?.params.canonical).toBeDefined();
  expect(capturedRequests[1]?.output?.blob.canonical).toBeUndefined();
});

test("outputPayload snapshots the payload before the gateway rewrites its id", async () => {
  let captured: CapturedRequest | undefined;
  const sink: CaptureSink = async ({ captured: request }) => {
    captured = request;
  };
  const payload = {
    id: "upstream-1",
    status: "completed",
    output: [{ id: "rs_1", type: "reasoning" }],
  };
  const handle = captureWith(sink)({
    workspaceId: "ws",
    capture: { settings: settings(), userId: "user-1" },
    requestId: "gen-1",
    protocol: "openai-responses",
    rawBody: { model: "m", input: "hi" },
    session: Promise.resolve(undefined),
    model: "m",
    stream: false,
    startedAt: 1000,
  });
  handle.outputPayload(payload);
  // The gateway rewrites ids in place after capture; the stored blob must not change.
  payload.id = "gen-1";
  payload.output[0]!.id = "rs_rewritten";
  await handle.finish({ status: "ok" });
  expect(captured?.output?.blob.canonical).toBe(
    canonicalJson({
      id: "upstream-1",
      status: "completed",
      output: [{ id: "rs_1", type: "reasoning" }],
    }),
  );
});

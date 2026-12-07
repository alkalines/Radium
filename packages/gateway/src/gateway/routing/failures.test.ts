import { APICallError, StreamProviderError } from "ai";
import { expect, test } from "bun:test";
import {
  boundedMessage,
  decideFailure,
  gatewayErrorFromBody,
  gatewayErrorPayload,
  upstreamFailureFromError,
  type UpstreamFailure,
} from "./failures";

const failures = [
  {
    status: 429,
    code: "usage_limit_reached",
    type: "usage_limit_reached",
    message: "Subscription usage limit reached.",
  },
  {
    status: 401,
    code: "invalid_api_key",
    type: "authentication_error",
    message: "Invalid API key.",
  },
  {
    status: 402,
    code: "insufficient_balance",
    type: "payment_required",
    message: "Insufficient provider balance.",
  },
];

test.each(failures)("retains upstream HTTP $status and code $code independently", (details) => {
  const error = new APICallError({
    message: "Provider HTTP error",
    url: "https://upstream.invalid",
    requestBodyValues: {},
    statusCode: details.status,
    responseBody: JSON.stringify({ error: details }),
    responseHeaders: { "retry-after": "15", authorization: "must-not-be-returned" },
  });
  const failure = upstreamFailureFromError(error, false);
  expect(gatewayErrorPayload(failure, "provider")).toEqual({ ...details, provider: "provider" });
  expect(JSON.stringify(gatewayErrorPayload(failure))).not.toContain("must-not-be-returned");
});

test("typed SDK errors inside HTTP 200 streams retain their quota status", () => {
  const failure = upstreamFailureFromError(
    new StreamProviderError({
      message: "Quota exhausted",
      code: "insufficient_quota",
      type: "insufficient_quota",
      statusCode: 429,
    }),
    true,
  );
  expect(failure).toMatchObject({ status: 429, code: "insufficient_quota", outputStarted: true });
});

test("arbitrary in-band provider codes survive without a provider-specific status guess", () => {
  const failure = upstreamFailureFromError(
    {
      type: "response.failed",
      response: {
        error: { code: "provider_custom_failure", message: "Provider rejected inference" },
      },
    },
    false,
  );
  expect(gatewayErrorPayload(failure)).toEqual({
    status: 502,
    code: "provider_custom_failure",
    message: "Provider rejected inference",
  });
});

const FAKE_OPENAI_KEY = "sk-proj-Ab3dEf7hIjKlMnOpQrStUvWxYz0123456789abcdEFGH";
const FAKE_ANTHROPIC_KEY = "sk-ant-api03-Ab3dEf7hIjKlMnOpQrStUvWxYz0123456789abcdEFGH";
const FAKE_RAD_KEY = "rad-sk-Ab3dEf7hIjKlMnOpQrStUvWxYz012345";
const FAKE_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const FAKE_OPAQUE_TOKEN = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6kM9pQr";

test.each([
  [`upstream rejected the key ${FAKE_OPENAI_KEY} for this account`, FAKE_OPENAI_KEY],
  [`upstream rejected the key ${FAKE_ANTHROPIC_KEY} for this account`, FAKE_ANTHROPIC_KEY],
  [`gateway key ${FAKE_RAD_KEY} is not recognized`, FAKE_RAD_KEY],
  [`Authorization: Bearer ${FAKE_JWT}`, FAKE_JWT],
  [`sent Bearer ${FAKE_OPAQUE_TOKEN} and it was refused`, FAKE_OPAQUE_TOKEN],
  [`request failed with api_key=${FAKE_OPAQUE_TOKEN} attached`, FAKE_OPAQUE_TOKEN],
  [`"authorization": "Bearer ${FAKE_OPAQUE_TOKEN}"`, FAKE_OPAQUE_TOKEN],
  [`presented token ${FAKE_OPAQUE_TOKEN} verbatim`, FAKE_OPAQUE_TOKEN],
])("boundedMessage redacts credential material: %s", (message, secret) => {
  const bounded = boundedMessage(message);
  expect(bounded).not.toContain(secret);
  expect(bounded).toContain("[redacted]");
});

test.each([
  "Rate limit reached for model claude-sonnet-4-5. Retry after 15 seconds.",
  "Model microsoft-phi-4-multimodal-instruct is not available on this provider.",
  "Invalid API key.",
  "Subscription usage limit reached.",
])("boundedMessage leaves ordinary error text unchanged: %s", (message) => {
  expect(boundedMessage(message)).toBe(message);
});

test("boundedMessage redacts before truncating to the length bound", () => {
  const atBound = `${"a".repeat(298)} ${FAKE_OPENAI_KEY}`;
  const bounded = boundedMessage(atBound);
  expect(bounded).not.toContain(FAKE_OPENAI_KEY.slice(0, 8));
  expect(bounded.length).toBeLessThanOrEqual(301);

  const long = boundedMessage("x".repeat(400));
  expect(long).toBe(`${"x".repeat(300)}…`);
});

test("redaction covers the HTTP payload, cooldown-ready message, and SDK bridge", () => {
  const message = `Provider rejected the presented key ${FAKE_OPENAI_KEY}.`;
  const error = new APICallError({
    message: "Provider HTTP error",
    url: "https://upstream.invalid",
    requestBodyValues: {},
    statusCode: 401,
    responseBody: JSON.stringify({ error: { status: 401, code: "invalid_api_key", message } }),
  });
  const failure = upstreamFailureFromError(error, false);
  // The persisted cooldown record stores this message (via failureReport's re-bound).
  expect(failure.message).not.toContain(FAKE_OPENAI_KEY);
  expect(boundedMessage(failure.message)).not.toContain(FAKE_OPENAI_KEY);
  expect(gatewayErrorPayload(failure).message).not.toContain(FAKE_OPENAI_KEY);

  // A hand-built failure cannot bypass redaction through the public payload.
  const payload = gatewayErrorPayload({
    kind: "http",
    status: 401,
    message,
    outputStarted: false,
  });
  expect(payload.message).not.toContain(FAKE_OPENAI_KEY);
  expect(payload.message).toContain("[redacted]");

  const bridged = gatewayErrorFromBody(
    { error: { status: 401, code: "invalid_api_key", message } },
    502,
  );
  expect(bridged?.details.message).not.toContain(FAKE_OPENAI_KEY);
  expect(upstreamFailureFromError(bridged, false).message).not.toContain(FAKE_OPENAI_KEY);
});

test("internal JSON and SSE errors preserve machine-readable details across the SDK bridge", () => {
  const details = { ...failures[2]!, provider: "provider" };
  const error = gatewayErrorFromBody({ error: details }, 502);
  expect(error?.details).toEqual(details);
  expect(gatewayErrorPayload(upstreamFailureFromError(error, true), details.provider)).toEqual(
    details,
  );
  expect(gatewayErrorFromBody({ choices: [] }, 502)).toBeUndefined();
});

test("a capability 400 fails over without a cooldown, while a universal 400 stops", () => {
  const capability: UpstreamFailure = {
    kind: "http",
    status: 400,
    message: "Explicit cache directives are not supported by this provider.",
    capability: true,
    outputStarted: false,
  };
  expect(decideFailure(capability, [], Date.now())).toMatchObject({
    action: "continue",
    retryRound: false,
  });
  expect(decideFailure(capability, [], Date.now()).reason).toBeUndefined();

  const universal: UpstreamFailure = { ...capability, capability: undefined };
  expect(decideFailure(universal, [], Date.now())).toMatchObject({ action: "stop" });
});

test("a capability failure after output started never fails over", () => {
  const committed: UpstreamFailure = {
    kind: "http",
    status: 400,
    message: "Unsupported provider setting: temperature.",
    capability: true,
    outputStarted: true,
  };
  expect(decideFailure(committed, [], Date.now())).toMatchObject({ action: "stop" });
});

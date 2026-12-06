# API

Radium exposes a focused subset of the OpenAI API on the deployment's own origin — the same origin as the web app, with no separate API host. The normative contract is the [gateway spec](../openspec/specs/gateway/spec.md); this page is the short operational reference. The pre-cutover original is preserved at [`docs/deprecated/api.md`](./deprecated/api.md).

```bash
export RADIUM_URL="http://localhost:3000"
export RADIUM_API_KEY="rad-sk-..."
```

Create the workspace API key as its owner in **Gateway > API Keys**. The key's workspace needs at least one enabled provider configuration and matching BYOK credentials before requests succeed. New requests do not require prepaid credits or a Radium charge.

## Authentication

Both endpoints require a bearer token:

```http
Authorization: Bearer rad-sk-...
```

A Gateway key authenticates to its workspace, not to a particular workspace member, and is distinct from the browser's Better Auth session and from Worker identities. Worker keys (minted by a Worker for its ACP agents' Gateway profiles) are answered by name when deleted, so an agent shows a readable error; other invalid keys get `The Authorization is invalid!`.

## List models

`GET /api/openai/v1/models` lists the models routable in the key's workspace.

## Chat completions

`POST /api/openai/v1/chat/completions` accepts the OpenAI-compatible chat request shape, including streaming (`"stream": true`, server-sent events) and tool calls. Radium routes the request over the workspace's configured providers and credentials, records usage as an operational estimate, and captures the full request/response only when the workspace has telemetry recording enabled (see the [telemetry spec](../openspec/specs/telemetry/spec.md)).

```bash
curl "$RADIUM_URL/api/openai/v1/chat/completions" \
  -H "Authorization: Bearer $RADIUM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "your-model-slug",
    "messages": [{ "role": "user", "content": "Hello" }],
    "stream": false
  }'
```

## Internal API

The web app and the Worker talk to the server over tRPC at `/api/trpc` and the `/api/ws` WebSocket (chat streams, ACP frames, presence, live invalidations) on the same origin. Those surfaces are typed by `packages/contracts` and the server router; their behavior is specified per capability under [`openspec/specs/`](../openspec/specs/), and they are not a public third-party API.

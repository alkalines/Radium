# Gateway Playground

## Why

Owners need a place to test non-conversational models and compare runs while composing a Session. The Playground belongs in the draft Tab where experimentation starts.

## What Changes

- Give developers editable JSON, copyable requests, responses and virtual commands, probability bars and vector previews.
- Expose live connectors through Chatroom's default-on selectable Radium tools for owners and members, with a virtual `radium` command and Code Mode functions.

- Switch an owner’s New Session Tab in place between its Composer and Radium Playground. Put saved runs on Home so the centered card has room for the editor and inspector.
- Image, Video, STT, and TTS panes appear as disabled planned entries (documented placeholder per the interface spec's planned-feature rule), with no fake data and no actions.
- Both panes call owner-only tRPC procedures in the gateway package that run the same decisions/embeddings services as the HTTP surfaces (shared validation and bounds, same failover, one usage row per call) in-process — never an HTTP self-call, never a client-supplied workspace, and captured through the normal Gateway workflow (session-derived workspace telemetry settings attributed to the calling owner, same record flags and full-payload capture as HTTP calls (complete vectors and asset payloads included when opted in); nothing is captured when telemetry is disabled, and no playground-specific path writes telemetry or usage records).
- Completed generations can be reopened, edited, rerun or deleted across devices. Temporary runs skip history. Both use normal Gateway accounting and capture.

## Capabilities

### New Capabilities

- None. This extends the existing Session and Gateway surfaces.

### Modified Capabilities

- `chatroom`: discover and run registered connectors from the Harness.

- `gateway`: owner-only playground procedures with the normal-capture, one-usage-row, shared-validation guarantees.
- `telemetry`: Playground calls are captured through the normal workflow when telemetry is enabled (owner-attributed, workspace record flags).
- `interface-design`: in-place Playground mode, ambient header, developer workbench and cloud history.

## Impact

- `packages/chatroom` consumes a Gateway connector port wired by `packages/server`; tool selection and discovery use `packages/contracts`.

- `packages/gateway`: `gateway.playground` procedures (decisions and embeddings calls) in the gateway router assembly, reusing the services from `gateway-decisions` and `gateway-embeddings`; no new HTTP routes.
- `apps/web`: the New Session toggle, Playground workbench and cloud history scoped by account and workspace.
- `packages/contracts`: playground request/response zod schemas shared by client and server validation.
- Depends on `gateway-decisions` and `gateway-embeddings` (the services it exercises). Add a Gateway history table.

## Out of scope

- Chat/model playground panes in this change: image/video/STT/TTS panes are placeholders only, and a conversational chat tester would duplicate the Session surface.
- Sharing, versioning or automatically uploading existing device history.
- Members cannot enter Playground or call its owner procedures. They can use configured connectors through Chatroom.

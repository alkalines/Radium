# Proposal

## Why

Charts and forms belong alongside the explanation. Calling a rendering tool adds a model step and can bury the result in a Code Mode trace.

## What Changes

Keep the existing opt-in selection and let the assistant mix Markdown and fenced OpenUI in its reply. Adopt the official OpenUI library for richer layouts, charts, tables and forms. Adapt unsafe components, retain local validation and use explicit follow-up actions. Remove waiting forms and rendering calls from both tool inventories.

## Capabilities

### Modified Capabilities

- `chatroom`: optional inline responses, validation and sealed history.
- `interface-design`: progressive rendering and inert fallback.
- `gateway`: completion across filtered frames.

## Impact

`packages/contracts` keeps the selection ID. `packages/chatroom` owns generation guidance and validation. `apps/web` renders the response. `packages/gateway` retains the streaming fix. Hosted correction, extra model calls, native rendering and UI-side data tools are out of scope.

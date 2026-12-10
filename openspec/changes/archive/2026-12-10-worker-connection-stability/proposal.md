# Proposal: Worker connection stability and on-demand Local AI refresh

## Why

The Worker control socket is closed by the server every time its 5-minute access token expires, so a healthy Worker visibly disconnects and reconnects on a fixed cadence, and any hiccup during that reconnect (token exchange, identity recheck, a busy machine missing a 5-second pong deadline) stretches the outage to tens of seconds with presence flapping offline. Separately, Local AI state only ever arrives on the Worker's periodic report cadence: an owner who installs an engine or pulls a model outside Radium has no way to ask a Worker to re-scan and report its current engines, models, and hardware now.

## What Changes

- Worker token rotation becomes make-before-break: before the token on the Worker's open socket expires, the server asks the client to replace that socket with a fresh-token one using tRPC's server-requested reconnect (the old socket keeps serving subscriptions until the new one is fully open, then hands off and drains). The hard `4401` close at expiry stays as the fallback when rotation does not complete, and revocation still closes every socket immediately.
- The Worker's client token cache refreshes earlier (120 s before expiry instead of 30 s) so the replacement socket's `connectionParams` always carry a fresh token, never the token that is about to expire.
- A transient `worker.current` failure after a successful verification no longer flips the Worker to disconnected or clears the verified identity: the Worker keeps reporting its last verified state and retries the check, while definitive refusals (refused token, revoked or mismatched identity) still disconnect immediately. Discharge of revocation remains per-call server-side regardless.
- Liveness tolerances widen for busy machines: both ends of the socket allow 20 s for a pong instead of 5 s, the Worker client retries reconnects on a capped 10 s backoff instead of 30 s, and downlink resubscription backs off with jitter instead of a fixed 5 s loop.
- Local AI gains an owner-signed `refresh` command kind: claiming it makes the Worker re-detect every engine, re-list models and hardware, and send a fresh bounded report (the report that already follows every command), receipting `done` without mutating any engine. It rides the existing sealed command queue, signature verification, and claim-once machinery exactly like `resolve`/`preflight`, and it is a quiet kind (no operation notification).
- Settings → Local AI gains a Refresh action that queues the signed refresh for each online Worker, so the panel's reported state advances on demand instead of at the next 30 s Worker report.
- The standalone `local-ai` CLI gains a `status` command that prints the manager's current snapshot (engines, models, hardware, operations) as bounded JSON, for on-host inspection without a server.

## Out of Scope

- Longer access-token lifetimes: the 5-minute TTL and per-call revocation recheck stay; rotation removes the visible disconnect without extending bearer-token exposure.
- Changing the `bun --watch` development workflow: a Worker started through root `bun run dev` still restarts when Worker/local-ai/contracts sources change, which is intended while developing those packages; a long-lived Worker should run via standalone `start`. This change only removes the disconnects that happen with no restart at all.
- Any new downlink notice, table, or transport: refresh reuses the `local-ai` notice, the command queue, and the report procedure.
- Browser-tab socket rotation: browser sessions renew server-side and are not token-socket based; only Worker sockets rotate.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `worker-backend`: token rotation on the Worker socket is make-before-break with the expiry close as fallback, transient identity-check failures do not flap a verified Worker offline, and liveness checks tolerate brief machine stalls.
- `local-ai`: owners can force an on-demand re-scan of a Worker's engines/models/hardware through a signed `refresh` command whose outcome is the fresh bounded report.

## Impact

- Server: `packages/agent-runtime/src/workers/sockets.ts` rotation timers and the reconnect request, `packages/platform/src/trpc/ws-bridge.ts` (socket `send` on the lifecycle interface, wider pong wait), contracts `packages/contracts/src/local-ai/contract.ts` (new payload kind), the command-kind DB check plus a generated migration, and the Worker integration in `packages/worker/src/local-ai/`.
- Worker: `packages/worker/src/control.ts` (client retry policy, pong timeout, identity-check tolerance, downlink backoff) and `packages/worker/src/auth/token.ts` (refresh skew).
- Web: a Refresh action in `apps/web/src/components/chatroom/local-ai-panel.tsx` using the existing signed queue path; no new procedure.
- Compatibility: older Workers that ignore a server reconnect request still reconnect the old way at expiry (hard close fallback); older servers reject the unknown `refresh` kind at queue time with the existing schema refusal, and no other command kind changes shape.

# Design

## Context

Chatroom specifies persistence and resume but not quiet periods. A browser lost an HTTP 200 reply about ten seconds after the main model finished. The server saved the reply about thirty seconds later. A concurrent request lasted sixty seconds, consistent with the Rich UI repair deadline. The stream waits for outstanding repairs without sending traffic. An idle cutoff fits the timing, but the closing hop is unknown. A disconnected sender misses normal dashboard auto-save.

## Goals / Non-Goals

Protect live readers during silent work. Do not retry the prompt, shorten repair time or treat a lost connection as permission to save a draft.

## Decisions

Send an SSE comment after five seconds of inactivity and repeat while quiet. Apply this only to complete event boundaries on each outgoing Chatroom response, after the replay branch splits. This keeps comments out of replay storage and saved messages. Changing one proxy timeout would not protect other hops. No new dependencies, ports, jobs, topics or tables.

## Risks / Trade-offs

- Slow readers could accumulate comments. Respect backpressure and stop timers on close, error or cancellation without stopping the producer for other readers.
- A buffering proxy could still hide traffic. Exercise a ten-second idle cutoff with a delayed final result over HTTP, alongside the existing chat and dashboard turn tests. This does not address absolute request deadlines.

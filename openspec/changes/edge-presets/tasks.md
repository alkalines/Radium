## 1. Adapters (T13.1)

- [x] 1.1 Implement edge adapters for the ports (Hyperdrive/Neon-class DB driver, TCP/HTTP Redis, R2-class blobs) behind the same interfaces
- [x] 1.2 Adapt `resumable-stream` generic Publisher/Subscriber over the edge kv/bus
- [x] 1.3 Run the port adapter test suite against the edge adapters (or the closest local equivalent) on both runtimes

## 2. Transport (T13.2)

- [x] 2.1 Select `httpSubscriptionLink` (SSE) for edge presets; keep WebSocket on Bun/Node
- [ ] 2.2 Verify subscription resume from `lastEventId` over SSE through a deployed preview

## 3. Builds and limits (T13.3–T13.4)

- [x] 3.1 Produce Cloudflare and Vercel builds from the same server package
- [ ] 3.2 Done when: a deployed preview passes the live-layer resume tests and a Gateway smoke test
- [x] 3.3 Document subscription-duration, HTTP/2-for-SSE, job-runner, and OPAQUE WASM limits in deployment docs

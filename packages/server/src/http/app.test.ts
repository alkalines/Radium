import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTRPCClient, httpBatchLink } from "@trpc/client";

import type { Ports } from "platform/ports/types";
import { getTestServices } from "../test/auth";
import { serveForTests } from "../test/http";
import type { AppRouter } from "../trpc/router";
import { createApp } from "./app";
import type { Services } from "./services";

let services: Services;
let app: ReturnType<typeof createApp>;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  services = await getTestServices();
  app = createApp(async () => services);
  server = serveForTests(app.fetch);
});

afterAll(async () => {
  await server.stop(true);
});

test("GET /api/health reports both dependencies", async () => {
  const response = await app.request("/api/health");

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok", postgres: true, valkey: true });
});

test("GET /api/health returns 503 when a dependency is down", async () => {
  const { ports } = services;
  const broken: Ports = {
    ...ports,
    kv: { ...ports.kv, command: () => Promise.reject(new Error("connection refused")) },
  };
  const response = await createApp(async () => ({ ...services, ports: broken })).request(
    "/api/health",
  );

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ status: "degraded", postgres: true, valkey: false });
});

test("GET /api/openui/image needs a session and refuses cross-site loads", async () => {
  const path = `/api/openui/image?url=${encodeURIComponent("https://example.com/a.png")}`;

  const anonymous = await app.request(path, { headers: { "Sec-Fetch-Site": "same-origin" } });
  expect(anonymous.status).toBe(401);

  const crossSite = await app.request(path, { headers: { "Sec-Fetch-Site": "cross-site" } });
  expect(crossSite.status).toBe(403);
  expect(await crossSite.json()).toEqual({ error: "Forbidden" });
});

test("typed queries run over the batched HTTP endpoint", async () => {
  const trpc = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url: `http://localhost:${server.port}/api/trpc` })],
  });
  const [first, second] = await Promise.all([
    trpc.system.health.query(),
    trpc.system.health.query(),
  ]);

  expect(first.status).toBe("ok");
  expect(second.status).toBe("ok");
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { fetchProxiedImage, type ResolveHost } from "./image-proxy";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const oversize = 8 * 1024 * 1024 + 1;

let server: Bun.Server<undefined>;
let upstreamHeaders: Headers | undefined;
const slowGate = Promise.withResolvers<void>();

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const image = (body: string | Uint8Array | ReadableStream, type: string) =>
        new Response(body, { headers: { "Content-Type": type } });
      const redirect = (location: string) =>
        new Response(null, { status: 302, headers: { Location: location } });

      switch (pathname) {
        case "/slow.png":
          await slowGate.promise;
          return image(png, "image/png");
        case "/ok.png":
          upstreamHeaders = request.headers;
          return image(png, "image/png; charset=binary");
        case "/logo.svg":
          return image('<svg xmlns="http://www.w3.org/2000/svg"/>', "image/svg+xml");
        case "/jpeg-as-png.png":
          return image(jpeg, "image/png");
        case "/html-as-gif.gif":
          return image("<html><script>alert(1)</script></html>", "image/gif");
        case "/huge.png":
          return image(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(png);
                controller.enqueue(new Uint8Array(oversize));
                controller.close();
              },
            }),
            "image/png",
          );
        case "/redirect-ok":
          return redirect("/ok.png");
        case "/redirect-literal":
          return redirect("http://127.0.0.1/ok.png");
        case "/redirect-lan":
          return redirect("http://lan.example/ok.png");
        case "/loop":
          return redirect("/loop");
        default:
          return new Response("missing", { status: 404 });
      }
    },
  });
});

afterAll(async () => {
  await server.stop(true);
});

/** Fake DNS: `images.example` is public; the other names reach a private address. */
const resolve: ResolveHost = async (hostname) => {
  if (hostname === "images.example") return [{ address: "93.184.216.34", family: 4 }];
  if (hostname === "lan.example") return [{ address: "10.0.0.7", family: 4 }];
  if (hostname === "mixed.example") {
    return [
      { address: "93.184.216.34", family: 4 },
      { address: "fd00::7", family: 6 },
    ];
  }
  throw new Error(`unexpected lookup of ${hostname}`);
};

/** Fetch through the documented test seam: guards run on `resolve`, bytes come from `server`. */
function proxy(url: string) {
  return fetchProxiedImage(url, {
    resolve,
    dialOverride: { address: "127.0.0.1", port: server.port! },
  });
}

describe("fetchProxiedImage", () => {
  test("serves a verified PNG with hardening headers and no viewer identity upstream", async () => {
    const result = await proxy("http://images.example/ok.png");

    if (!result.ok) throw new Error(`refused: ${result.reason}`);
    expect(result.body).toEqual(png);
    expect(result.headers).toEqual({
      "Content-Type": "image/png",
      "Content-Length": String(png.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=86400",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    expect(upstreamHeaders?.get("accept")).toBe(
      "image/avif,image/webp,image/png,image/jpeg,image/gif",
    );
    expect(upstreamHeaders?.get("user-agent")).toBe("Radium-Image-Proxy");
    for (const name of ["cookie", "referer", "authorization", "x-forwarded-for", "forwarded"]) {
      expect(upstreamHeaders?.has(name)).toBe(false);
    }
  });

  test("follows a redirect to a public image", async () => {
    const result = await proxy("http://images.example/redirect-ok");
    expect(result.ok && result.body).toEqual(png);
  });

  test("refuses private, loopback and metadata literal hosts", async () => {
    for (const url of [
      "http://127.0.0.1/ok.png",
      "http://2130706433/ok.png",
      "http://10.0.0.1/ok.png",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/ok.png",
      "http://[::ffff:192.168.0.1]/ok.png",
      "http://[fe80::1]/ok.png",
    ]) {
      expect([url, await proxy(url)]).toEqual([
        url,
        { ok: false, status: 403, reason: "blocked-address" },
      ]);
    }
  });

  test("refuses a name when any resolved address is private", async () => {
    for (const url of ["http://lan.example/ok.png", "https://mixed.example/ok.png"]) {
      expect(await proxy(url)).toEqual({ ok: false, status: 403, reason: "blocked-address" });
    }
  });

  test("refuses localhost through the system resolver", async () => {
    expect(await fetchProxiedImage("http://localhost:8080/ok.png")).toEqual({
      ok: false,
      status: 403,
      reason: "blocked-address",
    });
  });

  test("re-vets every redirect hop", async () => {
    for (const path of ["/redirect-literal", "/redirect-lan"]) {
      expect(await proxy(`http://images.example${path}`)).toEqual({
        ok: false,
        status: 403,
        reason: "blocked-address",
      });
    }
    expect(await proxy("http://images.example/loop")).toEqual({
      ok: false,
      status: 502,
      reason: "too-many-redirects",
    });
  });

  test("refuses SVG and bytes that do not match the declared type", async () => {
    for (const path of ["/logo.svg", "/jpeg-as-png.png", "/html-as-gif.gif"]) {
      expect(await proxy(`http://images.example${path}`)).toEqual({
        ok: false,
        status: 502,
        reason: "unsupported-type",
      });
    }
  });

  test("aborts a body larger than 8 MiB", async () => {
    expect(await proxy("http://images.example/huge.png")).toEqual({
      ok: false,
      status: 502,
      reason: "too-large",
    });
  });

  test("refuses upstream errors and malformed or disallowed URLs", async () => {
    expect(await proxy("http://images.example/missing.png")).toEqual({
      ok: false,
      status: 502,
      reason: "upstream-status",
    });
    for (const url of [
      "",
      "/relative.png",
      "ftp://images.example/ok.png",
      "data:image/png;base64,iVBORw0KGgo=",
      "http://user:pass@images.example/ok.png",
      "http://images.example:22/ok.png",
      `http://images.example/${"a".repeat(2048)}.png`,
    ]) {
      expect([url, await proxy(url)]).toEqual([
        url,
        { ok: false, status: 400, reason: "invalid-url" },
      ]);
    }
  });

  test("caps in-flight fetches at 16 and frees slots when they settle", async () => {
    const held = Array.from({ length: 16 }, () => proxy("http://images.example/slow.png"));

    expect(await proxy("http://images.example/ok.png")).toEqual({
      ok: false,
      status: 503,
      reason: "busy",
    });

    slowGate.resolve();
    for (const result of await Promise.all(held)) expect(result.ok).toBe(true);
    expect((await proxy("http://images.example/ok.png")).ok).toBe(true);
  });
});

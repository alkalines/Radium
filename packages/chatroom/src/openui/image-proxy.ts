import { lookup as dnsLookup } from "node:dns/promises";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

import { addressRisk } from "gateway/gateway/media";

/**
 * The anonymous image fetch behind `GET /api/openui/image`. Rich UI `Image(src)` URLs come from
 * users, tools and possibly prompt-injected text, so the browser never loads them directly: the
 * server fetches them without any viewer identity and returns only verified raster image bytes.
 *
 * SSRF: every hop's host is resolved through a custom socket `lookup`, which refuses the connection
 * when ANY resolved address is non-public (`addressRisk`). The check runs on the addresses the socket
 * actually dials, so a DNS answer that changes between a check and the connect cannot slip through.
 * IP-literal hosts skip `lookup`, so they are classified up front.
 */

const MAX_URL_LENGTH = 2048;
const MAX_REDIRECTS = 3;
/** Responses beyond this many bytes are aborted mid-stream. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Covers every hop, the connect and the whole body. */
const TIMEOUT_MS = 10_000;
/** Proxied fetches in flight per process; bounds buffered bodies to 16 × 8 MiB. */
const MAX_IN_FLIGHT = 16;
let inFlight = 0;

/** `URL.port` is empty for a scheme's default port. */
const allowedPorts: Record<string, true> = {
  "": true,
  "80": true,
  "443": true,
  "8080": true,
  "8443": true,
};

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

// Nothing identifies the viewer: no cookies, referer, forwarded client IP or browser user agent.
const upstreamHeaders = {
  Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif",
  "User-Agent": "Radium-Image-Proxy",
};

/** One resolved address of a host name, as `dns.lookup(host, { all: true })` returns it. */
export type ResolvedAddress = { address: string; family: number };

/** Resolves every address of `hostname`; the host is refused when any of them is non-public. */
export type ResolveHost = (hostname: string) => Promise<ResolvedAddress[]>;

export type ImageProxyOptions = {
  /** Defaults to the system resolver (`dns.lookup` with `all: true`). */
  resolve?: ResolveHost;
  /** Aborts the fetch early, e.g. when the requesting client disconnects. */
  signal?: AbortSignal;
  /**
   * Test seam only, never set by the route: after every guard of a hop has passed (URL rules, the
   * literal check and the risk check over all addresses `resolve` returned), dial this local
   * socket instead of the vetted address, so tests can serve upstream bytes from `Bun.serve`
   * without the network while the guards still run on the resolved addresses.
   */
  dialOverride?: { address: string; port: number };
};

/** Why an image was not served; deliberately never includes the requested URL. */
export type ImageRefusalReason =
  | "invalid-url"
  | "blocked-address"
  | "too-many-redirects"
  | "upstream-status"
  | "unsupported-type"
  | "too-large"
  | "timeout"
  | "unreachable"
  | "busy";

export type ImageProxyResult =
  | {
      ok: true;
      status: 200;
      /** The verified type and the response hardening headers the route sends as-is. */
      headers: Record<string, string>;
      body: Uint8Array<ArrayBuffer>;
    }
  | { ok: false; status: 400 | 403 | 502 | 503 | 504; reason: ImageRefusalReason };

const refusalStatus: Record<ImageRefusalReason, 400 | 403 | 502 | 503 | 504> = {
  "invalid-url": 400,
  "blocked-address": 403,
  "too-many-redirects": 502,
  "upstream-status": 502,
  "unsupported-type": 502,
  "too-large": 502,
  timeout: 504,
  unreachable: 502,
  busy: 503,
};

function refuse(reason: ImageRefusalReason): ImageProxyResult {
  return { ok: false, status: refusalStatus[reason], reason };
}

function hasBytes(bytes: Uint8Array, offset: number, signature: string): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let index = 0; index < signature.length; index++) {
    if (bytes[offset + index] !== signature.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * ISO-BMFF: the first box is `ftyp`, holding the major brand (offset 8), a minor version (offset
 * 12) and compatible brands (offset 16 onward); one brand must be AVIF.
 */
function isAvif(bytes: Uint8Array): boolean {
  if (!hasBytes(bytes, 4, "ftyp")) return false;
  const boxEnd = Math.min(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), bytes.length);
  for (let offset = 8; offset + 4 <= boxEnd; offset += 4) {
    if (offset === 12) continue;
    if (hasBytes(bytes, offset, "avif") || hasBytes(bytes, offset, "avis")) return true;
  }
  return false;
}

/** Magic-byte checks per accepted declared type; SVG and every other type are refused. */
const imageSignatures: Record<string, (bytes: Uint8Array) => boolean> = {
  "image/png": (bytes) => hasBytes(bytes, 0, "\x89PNG\r\n\x1a\n"),
  "image/jpeg": (bytes) => hasBytes(bytes, 0, "\xff\xd8\xff"),
  "image/gif": (bytes) => hasBytes(bytes, 0, "GIF87a") || hasBytes(bytes, 0, "GIF89a"),
  "image/webp": (bytes) => hasBytes(bytes, 0, "RIFF") && hasBytes(bytes, 8, "WEBP"),
  "image/avif": isAvif,
};

function vetUrl(value: string): URL | undefined {
  if (value.length > MAX_URL_LENGTH) return undefined;
  const url = URL.parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  if (url.username || url.password || !Object.hasOwn(allowedPorts, url.port)) return undefined;
  return url;
}

/** Opens one hop, or says why it was refused before or while connecting. */
async function openHop(
  url: URL,
  signal: AbortSignal,
  options: ImageProxyOptions,
): Promise<IncomingMessage | ImageRefusalReason> {
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (isIP(host) !== 0 && addressRisk(host)) return "blocked-address";

  const resolve = options.resolve ?? ((name) => dnsLookup(name, { all: true, verbatim: true }));
  const override = options.dialOverride;
  let blocked = false;
  const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
    void resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0 || addresses.some((entry) => addressRisk(entry.address))) {
          blocked = true;
          callback(new Error("The image host resolves to a non-public address."), "");
          return;
        }
        const dialled = override
          ? [{ address: override.address, family: isIP(override.address) }]
          : addresses;
        if (lookupOptions.all) callback(null, dialled);
        else callback(null, dialled[0]!.address, dialled[0]!.family);
      },
      (error: Error) => callback(error, ""),
    );
  };

  const { promise, resolve: settle, reject } = Promise.withResolvers<IncomingMessage>();
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const request = send(
    {
      hostname: host,
      port: override?.port ?? (url.port || undefined),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers: upstreamHeaders,
      lookup,
      // A fresh socket per hop, so every connect goes through `lookup`.
      agent: false,
      signal,
    },
    settle,
  );
  request.on("error", reject);
  request.end();

  try {
    return await promise;
  } catch {
    if (blocked) return "blocked-address";
    return signal.aborted ? "timeout" : "unreachable";
  }
}

/** The whole body, or `undefined` once it exceeds {@link MAX_IMAGE_BYTES} (the stream is torn down). */
async function readCapped(response: IncomingMessage): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.byteLength;
    if (size > MAX_IMAGE_BYTES) {
      response.destroy();
      return undefined;
    }
    chunks.push(chunk);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function acceptImage(
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<ImageProxyResult> {
  if (response.statusCode !== 200) {
    response.destroy();
    return refuse("upstream-status");
  }
  const declared = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const matchesSignature = Object.hasOwn(imageSignatures, declared)
    ? imageSignatures[declared]
    : undefined;
  if (!matchesSignature) {
    response.destroy();
    return refuse("unsupported-type");
  }
  if (Number(response.headers["content-length"]) > MAX_IMAGE_BYTES) {
    response.destroy();
    return refuse("too-large");
  }

  let body: Uint8Array<ArrayBuffer> | undefined;
  try {
    body = await readCapped(response);
  } catch {
    return refuse(signal.aborted ? "timeout" : "unreachable");
  }
  if (!body) return refuse("too-large");
  if (!matchesSignature(body)) return refuse("unsupported-type");

  return {
    ok: true,
    status: 200,
    headers: {
      "Content-Type": declared,
      "Content-Length": String(body.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=86400",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
    body,
  };
}

async function fetchHops(url: string, options: ImageProxyOptions): Promise<ImageProxyResult> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let target = url;
  for (let redirects = 0; ; redirects++) {
    const current = vetUrl(target);
    if (!current) return refuse("invalid-url");

    const response = await openHop(current, signal, options);
    if (typeof response === "string") return refuse(response);
    if (!redirectStatuses.has(response.statusCode ?? 0)) return acceptImage(response, signal);

    response.destroy();
    const location = response.headers.location;
    if (!location) return refuse("upstream-status");
    if (redirects === MAX_REDIRECTS) return refuse("too-many-redirects");
    target = URL.parse(location, current.href)?.href ?? "";
  }
}

/**
 * Fetches `url` anonymously as a raster image for the Rich UI image proxy. Accepts absolute
 * `http:`/`https:` URLs up to 2048 characters without credentials, on default ports or
 * 80/443/8080/8443; follows at most 3 redirects, re-vetting each hop; refuses any hop whose host
 * is or resolves to a non-public address. Serves only `200` responses declared as
 * png/jpeg/gif/webp/avif whose magic bytes match that type, up to 8 MiB, within 10 s overall.
 * At most 16 fetches run per process; beyond that it refuses at once as `busy` (503), so callers
 * may retry shortly. Never throws for upstream behaviour: every failure is a typed refusal.
 */
export async function fetchProxiedImage(
  url: string,
  options: ImageProxyOptions = {},
): Promise<ImageProxyResult> {
  if (inFlight >= MAX_IN_FLIGHT) return refuse("busy");
  inFlight++;
  try {
    return await fetchHops(url, options);
  } finally {
    inFlight--;
  }
}

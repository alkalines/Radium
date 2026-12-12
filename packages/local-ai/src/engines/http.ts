import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { boundedErrorDetail, errorDetailFromText } from "../errors.js";

/*
 * Shared loopback HTTP/JSON plumbing for the engine adapters. Engine APIs (DMR, Ollama,
 * Hipfire) are unauthenticated, so every adapter targets loopback by default and refuses a
 * non-loopback base unless a profile explicitly opted in. Responses are untrusted JSON:
 * callers narrow with the field readers below before reading anything.
 */

/** The fetch shape adapters depend on (the global `fetch`, injectable in tests). */
export type FetchFunction = typeof fetch;

/** Whether `raw` is a loopback URL (`localhost`, `127.*`, or `::1`); unparseable is not. */
export function isLoopbackUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.");
}

/** Trim a base URL and drop trailing slashes so paths join with exactly one separator. */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "/") end -= 1;
  return trimmed.slice(0, end);
}

/** Outcome of a JSON request: `ok` is false for HTTP errors and network failures alike. */
export interface JsonResponse {
  ok: boolean;
  status: number;
  value: unknown;
  /** Bounded error body text on an HTTP failure; the engine's own explanation, when it sent one. */
  errorText?: string;
}

/** Bytes of an error body worth reading; engines explain failures in far less, and bodies are untrusted. */
const MAX_ERROR_BODY_BYTES = 16_384;

/** Read at most {@link MAX_ERROR_BODY_BYTES} of a response body as text; best effort, never throws. */
async function boundedBodyText(response: Response): Promise<string> {
  try {
    if (response.body === null) return (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
      if (bytes >= MAX_ERROR_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
    return text.slice(0, MAX_ERROR_BODY_BYTES);
  } catch {
    return "";
  }
}

/**
 * GET/POST JSON without throwing: engine failures surface as `ok: false` (status 0 when the
 * request never got a response) so each adapter maps them to its own fixed code or reason.
 * A successful response with an unparseable or empty body yields `value: null`.
 */
export async function fetchJson(
  fetchFn: FetchFunction,
  url: string,
  init?: RequestInit,
): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetchFn(url, init);
  } catch {
    return { ok: false, status: 0, value: null };
  }
  if (!response.ok) {
    const errorText = await boundedBodyText(response);
    return {
      ok: false,
      status: response.status,
      value: null,
      ...(errorText.trim() === "" ? {} : { errorText }),
    };
  }
  try {
    const text = await response.text();
    if (text.trim() === "") return { ok: true, status: response.status, value: null };
    return { ok: true, status: response.status, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: true, status: response.status, value: null };
  }
}

/** Whether `url` answers at all (any non-error HTTP status counts as unreachable otherwise). */
export async function fetchOk(
  fetchFn: FetchFunction,
  url: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await fetchFn(url, signal ? { signal } : undefined);
    if (!response.ok) return false;
    // Drain small health bodies so keep-alive sockets return to the pool promptly.
    await response.text().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/** Narrow untrusted JSON to a plain record, or `null` when it is not an object. */
export function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value));
}

/** A non-empty string field, or `undefined` when the value is not one. */
export function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A finite numeric field, or `undefined` when the value is not one. */
export function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** An array field as `unknown[]`, or `[]` when the value is not an array. */
export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Strip a `sha256:` digest prefix, keeping the bare hex content digest. */
export function bareDigest(digest: string | undefined): string | undefined {
  if (digest === undefined) return undefined;
  return digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
}

/** Version text from `--version` CLI output (a semver token when present, else the first line). */
export function parseVersionOutput(text: string): string | undefined {
  const match = text.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/);
  if (match !== null) return match[0];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed.slice(0, 64);
  }
  return undefined;
}

/** Append non-empty lines of `text` to a log buffer, dropping the oldest beyond the 200-line cap. */
export function appendBoundedLines(buffer: string[], text: string): void {
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 0) buffer.push(line);
  }
  if (buffer.length > 200) buffer.splice(0, buffer.length - 200);
}

/** The last `limit` lines (capped at 200), so log excerpts stay bounded wherever they came from. */
export function boundedTail(lines: string[], limit = 200): string[] {
  const capped = Math.max(0, Math.min(Math.trunc(limit), 200));
  if (capped === 0 || lines.length === 0) return [];
  return lines.slice(lines.length - capped);
}

/**
 * Poll `check` until it passes or `timeoutMs` (measured on the injected clock) elapses.
 * The first check runs immediately, so an engine that is already up costs no delay.
 */
export async function pollUntil(
  check: () => Promise<boolean>,
  now: () => number,
  timeoutMs: number,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = now() + timeoutMs;
  for (;;) {
    let passed = false;
    try {
      passed = await check();
    } catch {
      passed = false;
    }
    if (passed) return true;
    if (now() >= deadline) return false;
    const timer = Promise.withResolvers<void>();
    setTimeout(timer.resolve, intervalMs);
    await timer.promise;
  }
}

/**
 * The engine's own explanation of a failed HTTP request, as bounded excerpt lines: the
 * message fields of the usual JSON error shapes (OpenAI-style `error.message`, plain
 * `message`, Docker Model Runner's `errorMessage`/`errorDescription` pair and its nested
 * raw-error list), falling back to the error body as text. Empty when the engine sent none.
 */
export function httpErrorDetail(response: JsonResponse): string[] {
  const text = response.errorText;
  if (text === undefined || text.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return errorDetailFromText(text);
  }
  const record = recordOf(parsed);
  if (record === null) return errorDetailFromText(text);
  const lines: string[] = [];
  const push = (value: unknown): void => {
    const message = stringOf(value);
    if (message !== undefined) lines.push(message);
  };
  const errorRecord = recordOf(record.error);
  push(errorRecord === null ? record.error : errorRecord.message);
  push(record.message);
  push(record.errorMessage);
  push(record.errorDescription);
  const details = recordOf(record.errorDetails);
  for (const raw of arrayOf(details?.rawErrorMessage)) push(raw);
  if (lines.length === 0) return errorDetailFromText(text);
  return boundedErrorDetail(lines);
}

/**
 * Total bytes under a store directory, bounded to `maxEntries` visited entries so a huge or
 * pathological tree cannot stall reporting. Returns `undefined` when the root cannot be read;
 * symlinks are not followed, so link cycles cannot inflate the count. Used for the Ollama and
 * Hipfire stores, whose layouts are plain directories on this host.
 */
export async function directoryBytesUsed(
  root: string,
  maxEntries = 10_000,
): Promise<number | undefined> {
  let total = 0;
  let seen = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      if (current === root) return undefined;
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > maxEntries) return total;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile()) {
        try {
          total += (await stat(path)).size;
        } catch {
          // A file vanishing mid-walk is skipped, not fatal to the byte total.
        }
      }
    }
  }
  return total;
}

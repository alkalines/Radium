import { CompletionRequestError } from "./routing/failures";

/**
 * Host classification for SSRF guards. IP literals classify by range and DNS names by suffix
 * (`localhost`, `.local`, `.internal`). The URL parser normalizes obfuscated IPv4 forms
 * (single-integer, octal, hex) to dotted quads and IPv4-mapped IPv6 to hex groups, so
 * classification on `url.hostname` sees the canonical address (trailing root dot stripped).
 * Media URLs refuse every non-public class; provider `api` URLs refuse link-local/metadata for
 * every adapter and loopback/private classes for the fixed official adapters only, so custom
 * openai-compatible LAN endpoints (and local AI engines) stay reachable.
 */

function ipv4Parts(hostname: string): number[] | undefined {
  const parts = hostname.split(".");
  if (parts.length !== 4) return undefined;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    numbers.push(value);
  }
  return numbers;
}

/** IPv6 groups of a literal host, expanded to eight groups; undefined for names and IPv4. */
function ipv6Groups(hostname: string): number[] | undefined {
  if (!hostname.includes(":")) return undefined;
  const halves = hostname.split("::");
  if (halves.length > 2) return undefined;
  const parseHalf = (half: string): number[] | undefined => {
    if (!half) return [];
    const groups: number[] = [];
    for (const piece of half.split(":")) {
      if (piece.includes(".")) {
        const v4 = ipv4Parts(piece);
        if (!v4) return undefined;
        groups.push(v4[0]! * 256 + v4[1]!, v4[2]! * 256 + v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(piece)) return undefined;
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };
  const head = parseHalf(halves[0]!);
  const tail = halves.length === 2 ? parseHalf(halves[1]!) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return undefined;
  return [...head, ...Array.from({ length: fill }, () => 0), ...tail];
}

/** Non-public address classes an SSRF guard refuses; `undefined` from a classifier means public. */
export type HostRisk = "metadata" | "link-local" | "loopback" | "private";

/** Packed IPv4 ranges by risk class; metadata exacts precede the ranges containing them. */
const ipv4Ranges: ReadonlyArray<[number, number, HostRisk]> = [
  [0xa9fea9fe, 0xa9fea9fe, "metadata"],
  [0x646464c8, 0x646464c8, "metadata"],
  [0xc00000c0, 0xc00000c0, "metadata"],
  [0xa9fe0000, 0xa9feffff, "link-local"],
  [0x7f000000, 0x7fffffff, "loopback"],
  [0x00000000, 0x00ffffff, "loopback"],
  [0x0a000000, 0x0affffff, "private"],
  [0xac100000, 0xac1fffff, "private"],
  [0xc0a80000, 0xc0a8ffff, "private"],
  [0x64400000, 0x647fffff, "private"],
  // Benchmarking 198.18.0.0/15, IETF protocol assignments 192.0.0.0/24.
  [0xc6120000, 0xc613ffff, "private"],
  [0xc0000000, 0xc00000ff, "private"],
  // Multicast 224.0.0.0/4 through reserved 240.0.0.0/4, including broadcast 255.255.255.255.
  [0xe0000000, 0xffffffff, "private"],
];

function ipv4Risk(parts: readonly number[]): HostRisk | undefined {
  const packed = parts[0]! * 16777216 + parts[1]! * 65536 + parts[2]! * 256 + parts[3]!;
  for (const [low, high, risk] of ipv4Ranges) {
    if (packed >= low && high >= packed) return risk;
  }
  return undefined;
}

/** Risk of an IPv4 address embedded as two IPv6 groups. */
function embeddedIpv4Risk(high: number, low: number): HostRisk | undefined {
  return ipv4Risk([high >> 8, high & 255, low >> 8, low & 255]);
}

/**
 * IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses reach
 * their embedded IPv4 address, so they classify as it does.
 */
function ipv6Risk(groups: readonly number[]): HostRisk | undefined {
  const zeroPrefix = groups.slice(0, 5).every((group) => group === 0);
  if (zeroPrefix && groups[5] === 0xffff) return embeddedIpv4Risk(groups[6]!, groups[7]!);
  const nat64 =
    groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0);
  if (nat64) return embeddedIpv4Risk(groups[6]!, groups[7]!);
  if (groups[0] === 0x2002) return embeddedIpv4Risk(groups[1]!, groups[2]!);

  if (groups.every((group) => group === 0)) return "loopback";
  if (groups[7] === 1 && groups.slice(0, 7).every((group) => group === 0)) return "loopback";
  if ((groups[0]! & 0xffc0) === 0xfe80) return "link-local";
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups[7] === 0x254) return "metadata";
  if ((groups[0]! & 0xfe00) === 0xfc00) return "private";
  // Multicast ff00::/8.
  if ((groups[0]! & 0xff00) === 0xff00) return "private";
  return undefined;
}

/**
 * Classify one bare IPv4/IPv6 address (as DNS resolution returns it, without brackets) for guards
 * that vet the address actually dialled rather than the URL host. Input that is not an IP literal
 * (a name, a zoned `fe80::1%eth0` address) fails closed as `private`.
 */
export function addressRisk(address: string): HostRisk | undefined {
  const v4 = ipv4Parts(address);
  if (v4) return ipv4Risk(v4);
  const v6 = ipv6Groups(address);
  if (v6) return ipv6Risk(v6);
  return "private";
}

function hostRisk(url: URL): HostRisk | undefined {
  const host = url.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[/, "").replace(/\]$/, "");
  const v4 = ipv4Parts(host);
  if (v4) return ipv4Risk(v4);
  const v6 = ipv6Groups(host);
  if (v6) return ipv6Risk(v6);
  if (host === "metadata" || host === "metadata.google.internal") return "metadata";
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (host.endsWith(".local") || host.endsWith(".internal")) return "private";
  return undefined;
}

/** A provider-fetchable resource, never a local path, inline document or credentialed URL. */
export function mediaUrl(value: string): URL {
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    throw new CompletionRequestError("Media requires an HTTP(S) URL without credentials.");
  }
  if (hostRisk(url)) {
    throw new CompletionRequestError(
      "Media URLs must not point to a private, local or metadata address.",
    );
  }
  return url;
}

/** Adapters whose endpoint is fixed by the vendor; a custom base URL there must stay public. */
const officialAdapters: Record<string, true> = {
  "@ai-sdk/openai": true,
  "@ai-sdk/anthropic": true,
  "@ai-sdk/google": true,
  "@openrouter/ai-sdk-provider": true,
  "@opencoredev/loginwithchatgpt-ai": true,
};

/**
 * Validate a provider `api` base URL (or a local-AI offer endpoint) before it is stored or
 * fetched: HTTP(S) only, no credentials, never a link-local/metadata literal host; official
 * adapters additionally refuse loopback/private literal hosts and local names. Custom
 * openai-compatible and local-AI endpoints may name LAN hosts. Throws a plain `Error` whose
 * message callers map to their surface (400 at import, a listing failure at fetch).
 */
export function providerApiUrl(value: string, npm: string): URL {
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    throw new Error("Provider api must be an HTTP(S) URL without credentials.");
  }
  const risk = hostRisk(url);
  if (risk === "metadata" || risk === "link-local") {
    throw new Error("Provider api must not point to a link-local or metadata address.");
  }
  if (risk && Object.hasOwn(officialAdapters, npm)) {
    throw new Error("Provider api for this adapter must not point to a private or local address.");
  }
  return url;
}

const mediaTypes: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/markdown",
  html: "text/html",
  json: "application/json",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mpeg: "video/mpeg",
};

/** Infer a type from a filename's extension only. */
export function mediaTypeForName(name: string, fallback = "application/pdf"): string {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension]! : fallback;
}

/** Infer a type from the path only; signed query strings must not change the file type. */
export function mediaTypeForUrl(url: URL, fallback = "application/pdf"): string {
  return mediaTypeForName(url.pathname, fallback);
}

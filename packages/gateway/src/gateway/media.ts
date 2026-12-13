import { CompletionRequestError } from "./pipeline";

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

/** Infer a type from the path only; signed query strings must not change the file type. */
export function mediaTypeForUrl(url: URL, fallback = "application/pdf"): string {
  const extension = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension]! : fallback;
}

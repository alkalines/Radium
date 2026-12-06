import type { ExportZip } from "./zip";

/**
 * A parsed `convex export` archive: one JSON object per line under `<table>/documents.jsonl`
 * (applications tables) or `_components/<component>/<table>/documents.jsonl` (component tables,
 * keyed here as `<component>:<table>`; the `_tables` schema-metadata entries real exports carry
 * beside them are skipped), plus `_storage/documents.jsonl` metadata and one file per
 * stored blob under `_storage/<id>[.<ext>]`. Values use Convex's lossless export JSON encoding:
 * `v.bytes()` is `{"$bytes": "<base64>"}` and integers are plain numbers, so bytes are decoded to
 * `Uint8Array` during the parse. A literal `{"$bytes": …}` inside a free-form JSON document would
 * decode too; no mapped document carries that shape.
 */

export type ExportRow = Record<string, unknown> & { _id: string; _creationTime: number };

export type StorageMeta = {
  sha256?: string;
  size?: number;
  contentType?: string;
};

export type ConvexExportData = {
  /** App tables by name; component tables as `<component>:<table>`. Absent tables are empty. */
  tables: Map<string, ExportRow[]>;
  /** Stored files by storage id, inflated. */
  storage: Map<string, Uint8Array>;
  /** `_storage/documents.jsonl` metadata by storage id. */
  storageMeta: Map<string, StorageMeta>;
};

/** Decodes standard or URL-safe base64, with or without padding. */
export function decodeBase64(text: string): Uint8Array {
  const normalized = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

/** Recursively replaces `{"$bytes": "<base64>"}` values with their bytes. */
function decodeBytes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeBytes);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value);
  if (entries.length === 1 && entries[0]![0] === "$bytes" && typeof entries[0]![1] === "string") {
    return decodeBase64(entries[0]![1]);
  }
  return Object.fromEntries(entries.map(([key, item]) => [key, decodeBytes(item)]));
}

/** Parses one `documents.jsonl` entry into rows, each row validated to carry `_id`/`_creationTime`. */
function parseRows(text: string, entryName: string): ExportRow[] {
  const rows: ExportRow[] = [];
  const seen = new Set<string>();
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`${entryName}:${index + 1} is not valid JSON`);
    }
    const decoded = decodeBytes(parsed);
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
      throw new Error(`${entryName}:${index + 1} is not a document object`);
    }
    const row = decoded as ExportRow;
    if (typeof row._id !== "string" || typeof row._creationTime !== "number") {
      throw new Error(`${entryName}:${index + 1} has no string _id or numeric _creationTime`);
    }
    if (seen.has(row._id)) {
      throw new Error(`${entryName} contains ${row._id} twice`);
    }
    seen.add(row._id);
    rows.push(row);
  }
  return rows;
}

/**
 * Reads a whole export ZIP into tables and stored files. Throws on a malformed archive; semantic
 * problems (missing preconditions, un-mappable rows) are the importer's job, not the parser's.
 */
export function parseConvexExport(zip: ExportZip): ConvexExportData {
  const tables = new Map<string, ExportRow[]>();
  const storage = new Map<string, Uint8Array>();
  const storageMeta = new Map<string, StorageMeta>();

  for (const name of zip.names()) {
    const parts = name.split("/");
    if (parts[0] === "_storage" && parts.length === 2) {
      if (parts[1] === "documents.jsonl") {
        for (const row of parseRows(zip.text(name), name)) {
          storageMeta.set(row._id, {
            sha256: typeof row.sha256 === "string" ? row.sha256 : undefined,
            size: typeof row.size === "number" ? row.size : undefined,
            contentType: typeof row.contentType === "string" ? row.contentType : undefined,
          });
        }
      } else {
        const id = parts[1]!.split(".")[0]!;
        storage.set(id, zip.read(name));
      }
      continue;
    }
    if (parts[0] === "_tables") continue;
    if (parts.length === 2 && parts[1] === "documents.jsonl") {
      tables.set(parts[0]!, parseRows(zip.text(name), name));
    } else if (
      parts[0] === "_components" &&
      parts.length === 4 &&
      parts[2] !== "_tables" &&
      parts[3] === "documents.jsonl"
    ) {
      tables.set(`${parts[1]}:${parts[2]}`, parseRows(zip.text(name), name));
    }
    // README.md, generated_schema.jsonl and anything else are not data.
  }

  return { tables, storage, storageMeta };
}

/** The rows of one export table, or an empty list when the export omits it. */
export function tableRows(data: ConvexExportData, name: string): ExportRow[] {
  return data.tables.get(name) ?? [];
}

/** A row problem found while mapping: the importer collects these and refuses before writing. */
export class RowIssue extends Error {
  constructor(
    readonly where: string,
    message: string,
  ) {
    super(message);
    this.name = "RowIssue";
  }
}

/** `<table>:<id>` context for error messages. */
export function rowWhere(table: string, row: ExportRow): string {
  return `${table}:${row._id}`;
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof Uint8Array) return "bytes";
  return typeof value;
}

function fail(where: string, field: string, expected: string, value: unknown): never {
  throw new RowIssue(where, `${field} must be ${expected}, got ${typeName(value)}`);
}

/** Reads a required string field. */
export function reqString(row: Record<string, unknown>, where: string, field: string): string {
  const value = row[field];
  if (typeof value !== "string") fail(where, field, "a string", value);
  return value;
}

/** Reads an optional string field; absent and `null` both read as `undefined`. */
export function optString(
  row: Record<string, unknown>,
  where: string,
  field: string,
): string | undefined {
  const value = row[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail(where, field, "a string", value);
  return value;
}

/** Reads a required finite number field. */
export function reqNumber(row: Record<string, unknown>, where: string, field: string): number {
  const value = row[field];
  if (typeof value !== "number" || !Number.isFinite(value)) fail(where, field, "a number", value);
  return value;
}

/** Reads an optional number field; absent and `null` both read as `undefined`. */
export function optNumber(
  row: Record<string, unknown>,
  where: string,
  field: string,
): number | undefined {
  const value = row[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) fail(where, field, "a number", value);
  return value;
}

/** Reads a required boolean field. */
export function reqBool(row: Record<string, unknown>, where: string, field: string): boolean {
  const value = row[field];
  if (typeof value !== "boolean") fail(where, field, "a boolean", value);
  return value;
}

/** Reads an optional boolean field with a default for absent/`null`. */
export function optBool(
  row: Record<string, unknown>,
  where: string,
  field: string,
  fallback: boolean,
): boolean {
  const value = row[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") fail(where, field, "a boolean", value);
  return value;
}

/** Reads a required bytes field (already decoded from `{"$bytes": …}`). */
export function reqBytes(row: Record<string, unknown>, where: string, field: string): Uint8Array {
  const value = row[field];
  if (!(value instanceof Uint8Array)) fail(where, field, "bytes", value);
  return value;
}

/** Reads an optional bytes field; absent and `null` both read as `undefined`. */
export function optBytes(
  row: Record<string, unknown>,
  where: string,
  field: string,
): Uint8Array | undefined {
  const value = row[field];
  if (value === undefined || value === null) return undefined;
  if (!(value instanceof Uint8Array)) fail(where, field, "bytes", value);
  return value;
}

/** Reads a required array field. */
export function reqArray(row: Record<string, unknown>, where: string, field: string): unknown[] {
  const value = row[field];
  if (!Array.isArray(value)) fail(where, field, "an array", value);
  return value;
}

/** Reads an optional array field; absent and `null` both read as `undefined`. */
export function optArray(
  row: Record<string, unknown>,
  where: string,
  field: string,
): unknown[] | undefined {
  const value = row[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) fail(where, field, "an array", value);
  return value;
}

/** Reads a required string-array field. */
export function reqStringArray(
  row: Record<string, unknown>,
  where: string,
  field: string,
): string[] {
  const value = reqArray(row, where, field);
  for (const item of value) {
    if (typeof item !== "string") fail(where, field, "an array of strings", value);
  }
  return value as string[];
}

/** Reads an optional string-array field; absent and `null` both read as `undefined`. */
export function optStringArray(
  row: Record<string, unknown>,
  where: string,
  field: string,
): string[] | undefined {
  const value = optArray(row, where, field);
  if (value === undefined) return undefined;
  for (const item of value) {
    if (typeof item !== "string") fail(where, field, "an array of strings", value);
  }
  return value as string[];
}

/** Reads a required object field. */
export function reqObject(
  row: Record<string, unknown>,
  where: string,
  field: string,
): Record<string, unknown> {
  return asRecord(where, field, row[field]);
}

/** Reads an optional object field; absent and `null` both read as `undefined`. */
export function optObject(
  row: Record<string, unknown>,
  where: string,
  field: string,
): Record<string, unknown> | undefined {
  const value = row[field];
  if (value === undefined || value === null) return undefined;
  return asRecord(where, field, value);
}

/** Validates an unknown value as a plain object. */
export function asRecord(where: string, field: string, value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    value instanceof Uint8Array
  ) {
    fail(where, field, "an object", value);
  }
  return value as Record<string, unknown>;
}

/** Converts a Convex millisecond timestamp field to a `Date`. */
export function msDate(value: number): Date {
  return new Date(value);
}

/** The row's `_creationTime` (seconds, fractional) as a `Date`. */
export function creationDate(row: ExportRow): Date {
  return new Date(Math.round(row._creationTime * 1000));
}

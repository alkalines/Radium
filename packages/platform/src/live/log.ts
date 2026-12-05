import { defineScript, type Kv } from "../ports/kv";

/**
 * One append-only log: a Valkey stream plus a small meta hash. Topics are named by the caller
 * (`user:{id}`, `worker:{id}`, `acp:{chat}:{epoch}`); the stream entry ID (`<ms>-<n>`) is the offset
 * clients resume from (`tracked()` event ID, `lastEventId`).
 */
export interface LiveTopic {
  /** Unique topic name. Must not contain `{` or `}` (used as the Valkey hash tag). */
  readonly name: string;
  /** Entries kept; appends trim the oldest beyond this. A reader behind the trim gets a reset. */
  readonly maxLen: number;
  /** Time to live of the whole topic, refreshed by every append. */
  readonly ttlMs: number;
}

/** A producer-sequenced entry covering sequence numbers `seqFrom..seqTo` (ACP frames). */
export interface SequencedEntry {
  data: string;
  seqFrom: number;
  seqTo: number;
}

export type AppendResult =
  /** Appended (or every entry was an exact retry). `lastId` is `null` for a still-empty topic. */
  | { status: "ok"; appended: number; lastId: string | null }
  /** The topic was closed; nothing was appended. */
  | { status: "closed" }
  /** A sequenced entry started after the next expected sequence number; nothing was appended. */
  | { status: "seq-gap"; nextSeq: number }
  /** A sequenced retry differs from what was appended under its `seqFrom` (or was trimmed). */
  | { status: "conflict" };

export interface LogEntry {
  id: string;
  data: string;
}

export interface LogPage {
  /** The offset the page was read after: the requested one, or where a fresh/reset read starts. */
  offset: string;
  /**
   * The requested offset can no longer be resumed: entries after it were trimmed or expired.
   * Reading restarted at the oldest retained point; the consumer must resynchronize.
   */
  gap: boolean;
  /** The topic is closed: no entry will follow the ones retained. */
  closed: boolean;
  entries: LogEntry[];
}

/** Stream entry IDs as Valkey writes them; `lastEventId` inputs are validated against it. */
export const LOG_OFFSET = /^\d{1,20}-\d{1,20}$/;

/**
 * Valkey keys of a topic. The braces are a hash tag so log and meta share a cluster slot (one
 * script touches both). The channel carries wake-ups only (`src/live/follow.ts`).
 */
export function topicKeys(topic: LiveTopic) {
  return {
    log: `live:{${topic.name}}:log`,
    meta: `live:{${topic.name}}:meta`,
    channel: `live:${topic.name}`,
  };
}

/**
 * Shared Lua helpers.
 *
 * `floor` (meta field) is the offset below which entries are gone: when a topic is (re)created it
 * is one millisecond before Valkey's clock, so every ID of an expired earlier incarnation is below
 * it and every new `XADD *` ID is above it; trimming raises it to the last removed ID. A reader
 * whose offset is below the floor has missed entries (`gap`).
 */
const LUA_HELPERS = `
local function parse_id(id)
  local ms, seq = string.match(id, "^(%d+)-(%d+)$")
  return tonumber(ms), tonumber(seq)
end

local function id_before(a, b)
  local am, as = parse_id(a)
  local bm, bs = parse_id(b)
  return am < bm or (am == bm and as < bs)
end

local function ensure_floor(meta, ttl)
  local floor = redis.call("HGET", meta, "floor")
  if floor then return floor end
  local now = redis.call("TIME")
  local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
  floor = string.format("%.0f-0", ms - 1)
  redis.call("HSET", meta, "floor", floor)
  redis.call("PEXPIRE", meta, ttl)
  return floor
end

local function fields(flat)
  local map = {}
  for i = 1, #flat, 2 do map[flat[i]] = flat[i + 1] end
  return map
end
`;

/**
 * KEYS: log, meta. ARGV: channel, maxLen, ttlMs, close ("1"/"0"), sequenced ("1"/"0"), then per
 * entry `data` or `seqFrom, seqTo, data`.
 *
 * The batch is validated before anything is written, so a refused batch appends nothing. A
 * sequenced entry below the next expected number is a retry and must match the appended entry
 * with the same `seqFrom` exactly; it is skipped, never appended twice.
 */
const appendScript = defineScript(`${LUA_HELPERS}
local log, meta = KEYS[1], KEYS[2]
local channel, max_len, ttl = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local close, sequenced = ARGV[4] == "1", ARGV[5] == "1"

if redis.call("HGET", meta, "closed") == "1" then return {"closed"} end

local fresh = {}
local next_seq = tonumber(redis.call("HGET", meta, "next") or "0")
local initial_next = next_seq
local retained = nil

local i = 6
while i <= #ARGV do
  if sequenced then
    local from, to, data = tonumber(ARGV[i]), tonumber(ARGV[i + 1]), ARGV[i + 2]
    if from < next_seq then
      -- Every entry covers at least one number, so the one starting at \`from\` is among the
      -- last (initial_next - from) entries if it is still retained.
      if retained == nil then
        retained = {}
        local count = math.min(initial_next - from, max_len)
        for _, entry in ipairs(redis.call("XREVRANGE", log, "+", "-", "COUNT", count)) do
          local f = fields(entry[2])
          if f.s then retained[tonumber(f.s)] = f end
        end
      end
      local previous = retained[from]
      if previous == nil or tonumber(previous.t) ~= to or previous.d ~= data then
        return {"conflict"}
      end
    elseif from > next_seq then
      return {"seq-gap", string.format("%.0f", next_seq)}
    else
      fresh[#fresh + 1] = {data, from, to}
      next_seq = to + 1
    end
    i = i + 3
  else
    fresh[#fresh + 1] = {ARGV[i]}
    i = i + 1
  end
end

local last_id = nil
if #fresh > 0 or close then
  ensure_floor(meta, ttl)
  for _, entry in ipairs(fresh) do
    if sequenced then
      last_id = redis.call("XADD", log, "*", "d", entry[1],
        "s", string.format("%.0f", entry[2]), "t", string.format("%.0f", entry[3]))
    else
      last_id = redis.call("XADD", log, "*", "d", entry[1])
    end
  end
  if sequenced and #fresh > 0 then
    redis.call("HSET", meta, "next", string.format("%.0f", next_seq))
  end

  local length = redis.call("XLEN", log)
  if length > max_len then
    local removed = redis.call("XRANGE", log, "-", "+", "COUNT", length - max_len)
    redis.call("HSET", meta, "floor", removed[#removed][1])
    redis.call("XTRIM", log, "MAXLEN", max_len)
  end

  if close then redis.call("HSET", meta, "closed", "1") end
  if length > 0 then redis.call("PEXPIRE", log, ttl) end
  redis.call("PEXPIRE", meta, ttl)
end

if last_id == nil then
  local last = redis.call("XREVRANGE", log, "+", "-", "COUNT", 1)[1]
  if last then last_id = last[1] end
end
if #fresh > 0 or close then redis.call("PUBLISH", channel, last_id or "") end

return {"ok", #fresh, last_id or ""}
`);

/**
 * KEYS: log, meta. ARGV: after ("" = no offset), count, ttlMs, fromStart ("1"/"0").
 * Returns `{offset, gap, closed, entries}`.
 */
const readScript = defineScript(`${LUA_HELPERS}
local log, meta = KEYS[1], KEYS[2]
local after, count, ttl, from_start = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4] == "1"

-- Reading a topic that does not exist yet creates its floor, so a reader that starts here and
-- later resumes is not mistaken for one from an expired incarnation.
local floor = ensure_floor(meta, ttl)
local gap = 0

if after == "" then
  if from_start then
    after = floor
  else
    local last = redis.call("XREVRANGE", log, "+", "-", "COUNT", 1)[1]
    after = last and last[1] or floor
  end
elseif id_before(after, floor) then
  gap = 1
  after = floor
end

local entries = redis.call("XRANGE", log, "(" .. after, "+", "COUNT", count)
local closed = redis.call("HGET", meta, "closed") == "1" and 1 or 0
return {after, gap, closed, entries}
`);

/**
 * Appends entries to `topic` atomically and wakes its followers (one `PUBLISH` in the same
 * script, so an appended entry is never left without a wake). Entries are all plain strings or
 * all {@link SequencedEntry}; sequenced appends are idempotent per `seqFrom` (exact retries are
 * skipped) and refuse gaps. With `close`, the topic accepts no further appends and followers end
 * after the last entry. Refreshes the topic's TTL.
 */
export async function appendToLog(
  kv: Kv,
  topic: LiveTopic,
  entries: readonly string[] | readonly SequencedEntry[],
  options: { close?: boolean } = {},
): Promise<AppendResult> {
  const keys = topicKeys(topic);
  const sequenced = entries.length > 0 && typeof entries[0] !== "string";

  const args = [
    keys.channel,
    String(topic.maxLen),
    String(topic.ttlMs),
    options.close ? "1" : "0",
    sequenced ? "1" : "0",
  ];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (sequenced) throw new Error("appendToLog: mixed plain and sequenced entries");
      args.push(entry);
      continue;
    }

    if (!sequenced) throw new Error("appendToLog: mixed plain and sequenced entries");
    if (
      !Number.isSafeInteger(entry.seqFrom) ||
      !Number.isSafeInteger(entry.seqTo) ||
      entry.seqFrom < 0 ||
      entry.seqTo < entry.seqFrom
    ) {
      throw new Error("appendToLog: invalid sequence range");
    }
    args.push(String(entry.seqFrom), String(entry.seqTo), entry.data);
  }

  const reply = (await kv.eval(appendScript, [keys.log, keys.meta], args)) as [
    string,
    ...unknown[],
  ];
  switch (reply[0]) {
    case "ok":
      return {
        status: "ok",
        appended: Number(reply[1]),
        lastId: reply[2] === "" ? null : String(reply[2]),
      };
    case "seq-gap":
      return { status: "seq-gap", nextSeq: Number(reply[1]) };
    case "closed":
      return { status: "closed" };
    case "conflict":
      return { status: "conflict" };
    default:
      throw new Error(`appendToLog: unexpected reply ${String(reply[0])}`);
  }
}

/**
 * Reads up to `count` entries after `after` (exclusive). Without `after`, `from` picks the start:
 * `"end"` (only what is appended from now on) or `"start"` (every retained entry). An `after` the
 * log can no longer serve sets `gap` and restarts at the oldest retained entry.
 */
export async function readLog(
  kv: Kv,
  topic: LiveTopic,
  options: { after: string | null; from: "start" | "end"; count: number },
): Promise<LogPage> {
  const keys = topicKeys(topic);
  if (options.after !== null && !LOG_OFFSET.test(options.after)) {
    throw new Error("readLog: invalid offset");
  }

  const reply = (await kv.eval(
    readScript,
    [keys.log, keys.meta],
    [
      options.after ?? "",
      String(options.count),
      String(topic.ttlMs),
      options.from === "start" ? "1" : "0",
    ],
  )) as [string, number, number, [string, string[]][]];

  const [offset, gap, closed, raw] = reply;
  const entries: LogEntry[] = [];
  for (const [id, flat] of raw) {
    for (let index = 0; index < flat.length; index += 2) {
      if (flat[index] === "d") entries.push({ id, data: flat[index + 1]! });
    }
  }

  return { offset, gap: Number(gap) === 1, closed: Number(closed) === 1, entries };
}

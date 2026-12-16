import { toast } from "sonner";
import { useMemo } from "react";
import {
  connectors,
  type ConnectorRequest,
  type ConnectorResult,
  type Operation,
} from "contracts/gateway/playground";
import { CopyIcon, TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export function Copy({
  label,
  text,
  iconOnly = false,
}: {
  label: string;
  text?: string;
  iconOnly?: boolean;
}) {
  return (
    <Button
      size="xs"
      className="rounded-md px-1 text-muted-foreground sm:px-2"
      title={label}
      aria-label={label}
      variant="ghost"
      disabled={!text}
      onClick={async () => {
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          toast.success("Copied");
        } catch {
          toast.error("Clipboard unavailable.");
        }
      }}
    >
      <CopyIcon />
      {iconOnly ? <span className="sr-only">{label}</span> : label}
    </Button>
  );
}

/** The public HTTP surface each operation mirrors, for the quiet footer note and curl copy. */
export const playgroundEndpoints: Record<Operation, string> = {
  decisions: "/api/gateway/v1/decisions",
  extractions: "/api/gateway/v1/extractions",
  embeddings: "/api/openai/v1/embeddings",
};

function errorMessage(body: unknown): string | undefined {
  if (typeof body === "string") return body;
  if (!body || typeof body !== "object" || !("error" in body)) return undefined;
  const error = body.error;
  if (!error || typeof error !== "object" || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}

/** Gateway error envelopes keep their message visible even without a raw JSON pane. */
function ErrorText({ body }: { body: unknown }) {
  const message = errorMessage(body);
  if (!message) return null;
  return (
    <span role="alert" className="wrap-anywhere text-destructive">
      {message.slice(0, 2000)}
    </span>
  );
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** One embedding as numbers: float arrays pass through, base64 decodes as little-endian float32. */
function decodeVector(embedding: unknown): number[] | undefined {
  if (Array.isArray(embedding) && embedding.every((value) => typeof value === "number"))
    return embedding as number[];
  if (typeof embedding !== "string") return undefined;
  try {
    const binary = atob(embedding);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const values: number[] = [];
    for (let offset = 0; offset + 4 <= bytes.byteLength; offset += 4)
      values.push(view.getFloat32(offset, true));
    return values.length ? values : undefined;
  } catch {
    return undefined;
  }
}

const MAX_MAP_COLUMNS = 128;
const MAX_MAP_ROWS = 24;

/**
 * A vector map: dimensions across, vectors down. Cell shade is magnitude, hue is sign
 * (brand orange positive, signal blue negative), so a batch reads as a texture at a glance.
 * Columns and rows are sampled past the caps and say so; cell values stay in the title.
 */
function VectorMap({ vectors, total = vectors.length }: { vectors: number[][]; total?: number }) {
  const dimensions = vectors[0]?.length ?? 0;
  if (!dimensions || !vectors.length) return null;
  const stride = Math.ceil(dimensions / MAX_MAP_COLUMNS);
  const columns = Array.from(
    { length: Math.ceil(dimensions / stride) },
    (_, index) => index * stride,
  );
  const rows = vectors.slice(0, MAX_MAP_ROWS);
  let peak = 0;
  for (const row of rows)
    for (const column of columns) peak = Math.max(peak, Math.abs(row[column] ?? 0));
  return (
    <div className="grid gap-1.5">
      <div
        role="img"
        aria-label={`Vector map: ${total} ${total === 1 ? "vector" : "vectors"} by ${dimensions} dimensions`}
        className="grid gap-px"
        style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}
      >
        {rows.flatMap((row, rowIndex) =>
          columns.map((column) => {
            const value = row[column] ?? 0;
            const intensity = peak > 0 ? Math.abs(value) / peak : 0;
            let shade = "transparent";
            if (value !== 0) {
              const hue = value > 0 ? "brand" : "signal-running";
              shade = `color-mix(in oklab, var(--${hue}) ${Math.round(12 + intensity * 88)}%, transparent)`;
            }
            return (
              <span
                key={`${rowIndex}:${column}`}
                aria-hidden="true"
                className="aspect-square w-full"
                style={{ backgroundColor: shade }}
                title={`vector ${rowIndex + 1} · dim ${column} · ${value}`}
              />
            );
          }),
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-subtle-foreground">
        <span>
          {dimensions} dims
          {stride > 1 ? ` · every ${stride}${dimensions % stride ? "th" : ""}` : ""}
          {total > MAX_MAP_ROWS ? ` · first ${MAX_MAP_ROWS} of ${total} vectors` : ""}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2 bg-signal-running" /> negative
          <span aria-hidden="true" className="size-2 bg-brand" /> positive
          <span className="tabular-nums">peak {peak.toFixed(3)}</span>
        </span>
      </div>
    </div>
  );
}

function EmbeddingsSummary({ body }: { body: unknown }) {
  // Parse and decode once per result body: the draft re-renders on every keystroke, but the
  // body identity only changes when a run completes. Only rows the map can show are decoded.
  const decoded = useMemo(() => {
    const result = connectors.embeddings.response.safeParse(body);
    if (!result.success) return undefined;
    const vectors = result.data.data
      .slice(0, MAX_MAP_ROWS)
      .map((entry) => decodeVector(entry.embedding))
      .filter((vector) => vector !== undefined);
    return { data: result.data, vectors };
  }, [body]);
  if (!decoded) return <ErrorText body={body} />;
  const { data, usage } = decoded.data;
  const { vectors } = decoded;
  const first = data[0]?.embedding;
  const dimensions =
    vectors[0]?.length ??
    (typeof first === "string"
      ? Math.floor((first.replace(/=+$/, "").length * 6) / 32)
      : first?.length);
  let visual;
  if (vectors.length) {
    visual = <VectorMap vectors={vectors} total={data.length} />;
  } else if (first) {
    visual = (
      <code className="break-all">
        {typeof first === "string" ? first.slice(0, 64) : first.slice(0, 6).join(", ")}
        {first.length > (typeof first === "string" ? 64 : 6) ? "…" : ""}
      </code>
    );
  }
  return (
    <div className="grid gap-3">
      <span className="tabular-nums">
        {usage.total_tokens} tokens · {data.length} {data.length === 1 ? "vector" : "vectors"} ×{" "}
        {dimensions} dimensions
      </span>
      {visual}
    </div>
  );
}

function DecisionsSummary({ body }: { body: unknown }) {
  const result = connectors.decisions.response.safeParse(body);
  if (!result.success) return <ErrorText body={body} />;
  const { usage, answers } = result.data;
  return (
    <div className="grid gap-3">
      <span className="tabular-nums">
        {usage.input_tokens} input · {usage.output_tokens} output tokens
      </span>
      {Object.entries(answers).map(([key, answer]) => {
        const probabilities = answer.type === "noul" ? { true: answer.noul } : answer.probabilities;
        const value = answer.choice ?? answer.score ?? answer.box ?? answer.type;
        return (
          <div key={key} className="grid gap-1 wrap-anywhere">
            <span>
              <code className="font-mono text-xs">{key}</code> ·{" "}
              {typeof value === "object" ? JSON.stringify(value) : String(value)}
            </span>
            {probabilities && typeof probabilities === "object"
              ? Object.entries(probabilities).map(
                  ([label, p]) =>
                    typeof p === "number" && (
                      <div className="flex items-center gap-2" key={label}>
                        <span className="font-mono text-xs">{label}</span>
                        <div className="h-1 flex-1 rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${Math.min(100, Math.max(0, p * 100))}%` }}
                          />
                        </div>
                        <span className="tabular-nums">{(p * 100).toFixed(1)}%</span>
                      </div>
                    ),
                )
              : null}
          </div>
        );
      })}
    </div>
  );
}

type Span = [number, number];

function spanOf(answer: Record<string, unknown>): Span | undefined {
  const span = answer.span;
  if (Array.isArray(span) && typeof span[0] === "number" && typeof span[1] === "number")
    return [span[0], span[1]];
  return undefined;
}

/** The state text with each extracted span lit up; offsets are code points, as served. */
function HighlightedState({ state, spans }: { state: string; spans: Span[] }) {
  if (!spans.length) return null;
  const points = Array.from(state);
  const ordered = [...spans].sort((a, b) => a[0] - b[0]);
  const segments: { text: string; hit: boolean }[] = [];
  let cursor = 0;
  for (const [start, end] of ordered) {
    const from = Math.max(cursor, Math.min(start, points.length));
    const to = Math.max(from, Math.min(end, points.length));
    if (from > cursor) segments.push({ text: points.slice(cursor, from).join(""), hit: false });
    if (to > from) segments.push({ text: points.slice(from, to).join(""), hit: true });
    cursor = to;
  }
  if (cursor < points.length) segments.push({ text: points.slice(cursor).join(""), hit: false });
  return (
    <p className="rounded-lg bg-background/60 p-3 text-sm leading-6 wrap-anywhere">
      {segments.map((segment, index) =>
        segment.hit ? (
          // oxlint-disable-next-line react/no-array-index-key -- segments are positional slices of one text
          <mark key={index} className="rounded-sm bg-brand/35 px-0.5 text-foreground">
            {segment.text}
          </mark>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- segments are positional slices of one text
          <span key={index}>{segment.text}</span>
        ),
      )}
    </p>
  );
}

function ExtractionsSummary({ body, state }: { body: unknown; state?: string }) {
  const result = connectors.extractions.response.safeParse(body);
  if (!result.success) return <ErrorText body={body} />;
  const { usage, answers } = result.data;
  const spans = Object.values(answers)
    .map((answer) => spanOf(answer as Record<string, unknown>))
    .filter((span): span is Span => span !== undefined);
  return (
    <div className="grid gap-3">
      <span className="tabular-nums">
        {usage.input_tokens} input · {usage.output_tokens} output tokens
      </span>
      {state ? <HighlightedState state={state} spans={spans} /> : null}
      {Object.entries(answers).map(([key, rawAnswer]) => {
        const answer = rawAnswer as Record<string, unknown>;
        const confidence =
          typeof answer.confidence === "number"
            ? `${(answer.confidence * 100).toFixed(1)}%`
            : undefined;
        const pNull =
          typeof answer.p_null === "number" ? `${(answer.p_null * 100).toFixed(1)}%` : undefined;
        const range = [answer.p10, answer.median, answer.p90]
          .filter((value) => typeof value === "number")
          .join(" · ");
        const chipClass = "rounded-md bg-background/60 px-1.5 py-0.5 font-mono text-xs";
        let valueView;
        if (answer.type === "refusal") {
          valueView = <span className="text-muted-foreground">refused</span>;
        } else if (Array.isArray(answer.value)) {
          valueView = answer.value.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- list items are positional
            <span key={index} className={chipClass}>
              {displayValue(item)}
            </span>
          ));
        } else {
          valueView = (
            <span className={answer.value == null ? "text-muted-foreground" : "font-medium"}>
              {displayValue(answer.value)}
            </span>
          );
        }
        return (
          <div key={key} className="grid gap-1">
            <span className="flex flex-wrap items-baseline gap-x-2 wrap-anywhere">
              <code className="font-mono text-xs">{key}</code>
              <span className="font-mono text-[11px] text-subtle-foreground">
                {displayValue(answer.type)}
              </span>
              {valueView}
            </span>
            {(answer.guess !== undefined || confidence || pNull || range) && (
              <span className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-subtle-foreground tabular-nums">
                {answer.guess !== undefined && <span>guess {displayValue(answer.guess)}</span>}
                {confidence && <span>confidence {confidence}</span>}
                {pNull && <span>p_null {pNull}</span>}
                {range && <span>p10 · median · p90 {range}</span>}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Summary({
  operation,
  body,
  request,
}: {
  operation: Operation;
  body: unknown;
  request?: ConnectorRequest;
}) {
  if (operation === "embeddings") return <EmbeddingsSummary body={body} />;
  if (operation === "extractions")
    return (
      <ExtractionsSummary
        body={body}
        state={request?.operation === "extractions" ? request.body.state : undefined}
      />
    );
  return <DecisionsSummary body={body} />;
}

export function ResponsePane({
  request,
  operation,
  result,
  error,
  pending,
}: {
  request?: ConnectorRequest;
  operation: Operation;
  result?: ConnectorResult;
  error?: string;
  pending: boolean;
}) {
  const response = useMemo(() => {
    if (!result) return undefined;
    const json = JSON.stringify(result.body, null, 2);
    return { json, bytes: new TextEncoder().encode(json).byteLength };
  }, [result]);
  const responseJson = response?.json;
  let emptyHint = "the answers here";
  if (operation === "embeddings") emptyHint = "its vectors mapped here";
  if (operation === "extractions") emptyHint = "the extracted text lit up in your state";
  return (
    <section className="flex min-w-0 flex-col border-t bg-muted md:min-h-0 md:border-t-0 md:border-l">
      <div className="flex h-11 items-center justify-between border-b px-4">
        <h2 className="flex items-center gap-2 text-xs font-medium">
          <TerminalIcon className="size-3.5" />
          Response
        </h2>
        <Copy label="Copy response" text={responseJson} iconOnly />
      </div>
      <div aria-live="polite" className="grid min-w-0 content-start gap-4 p-4 text-sm">
        {error && (
          <span role="alert" className="wrap-anywhere text-destructive">
            {error.slice(0, 2000)}
          </span>
        )}
        {pending && <span className="text-muted-foreground">Running…</span>}
        {!result && !error && !pending && (
          <p className="text-xs text-muted-foreground">
            No result yet. Run the request to see {emptyHint}.
          </p>
        )}
        {result && (
          <>
            <div className="flex flex-wrap gap-3 text-xs tabular-nums">
              <span className={result.status >= 400 ? "text-destructive" : "text-signal-success"}>
                Status {result.status}
              </span>
              <span>{result.latency} ms</span>
              {result.cost !== undefined && <span>${result.cost}</span>}
            </div>
            <Summary operation={operation} body={result.body} request={request} />
          </>
        )}
      </div>
      <div className="mt-auto flex items-center gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
        <code>application/json</code>
        {/* The equivalent HTTP surface, kept quiet: the pane is a workbench, not a REST client. */}
        <code className="min-w-0 truncate" title={playgroundEndpoints[operation]}>
          {playgroundEndpoints[operation]}
        </code>
        {responseJson && (
          <span className="ml-auto tabular-nums">{response?.bytes.toLocaleString()} bytes</span>
        )}
      </div>
    </section>
  );
}

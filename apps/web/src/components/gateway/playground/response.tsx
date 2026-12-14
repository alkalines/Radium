import { toast } from "sonner";
import { connectors, type ConnectorResult, type Operation } from "contracts/gateway/playground";
import { BracesIcon, CopyIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CodeBlockContent, CodeBlockLine } from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";

export function Copy({ label, text }: { label: string; text?: string }) {
  return (
    <Button
      size="xs"
      className="rounded-md px-1 text-muted-foreground sm:px-2"
      title={label}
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
      {label}
    </Button>
  );
}

function Summary({ operation, body }: { operation: Operation; body: unknown }) {
  if (operation === "embeddings") {
    const result = connectors.embeddings.response.safeParse(body);
    if (!result.success) return null;
    const { data, usage } = result.data;
    const first = data[0]?.embedding;
    const dimensions =
      typeof first === "string"
        ? Math.floor((first.replace(/=+$/, "").length * 6) / 32)
        : first?.length;
    return (
      <div className="grid gap-2">
        <span>
          {usage.total_tokens} tokens · {data.length} {data.length === 1 ? "vector" : "vectors"} ×{" "}
          {dimensions} dimensions
        </span>
        {first && (
          <code className="break-all">
            {typeof first === "string" ? first.slice(0, 64) : first.slice(0, 6).join(", ")}
            {first.length > (typeof first === "string" ? 64 : 6) ? "…" : ""}
          </code>
        )}
      </div>
    );
  }
  const result = connectors.decisions.response.safeParse(body);
  if (!result.success) return null;
  const { usage, answers } = result.data;
  return (
    <div className="grid gap-3">
      <span>
        {usage.input_tokens} input · {usage.output_tokens} output tokens
      </span>
      {Object.entries(answers).map(([key, answer]) => {
        const probabilities = answer.type === "noul" ? { true: answer.noul } : answer.probabilities;
        const value = answer.choice ?? answer.score ?? answer.box ?? answer.type;
        return (
          <div key={key} className="grid gap-1 wrap-anywhere">
            <span>
              {key} · {typeof value === "object" ? JSON.stringify(value) : String(value)}
            </span>
            {probabilities && typeof probabilities === "object"
              ? Object.entries(probabilities).map(
                  ([label, p]) =>
                    typeof p === "number" && (
                      <div className="flex items-center gap-2" key={label}>
                        {label}
                        <div className="h-1 flex-1 rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${Math.min(100, Math.max(0, p * 100))}%` }}
                          />
                        </div>
                        {(p * 100).toFixed(1)}%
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

function JsonView({ json }: { json: string }) {
  const lines = useHighlightedCode(json.slice(0, 64000), "json");
  return (
    <>
      <CodeBlockContent lineNumbers className="max-h-[52vh] text-xs leading-5">
        {lines.map((line, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- these stateless rows represent fixed editor line numbers, including identical lines
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
      {json.length > 64000 && (
        <p className="px-4 pb-3 text-xs text-muted-foreground">
          Preview truncated. Copy for the full JSON.
        </p>
      )}
    </>
  );
}

export function ResponsePane({
  request,
  operation,
  result,
  error,
  pending,
}: {
  request?: string;
  operation: Operation;
  result?: ConnectorResult;
  error?: string;
  pending: boolean;
}) {
  const [preview, setPreview] = useState(false);
  const showRequest = preview || (!result && !error && !pending);
  const json = showRequest ? request : result && JSON.stringify(result.body, null, 2);
  return (
    <section className="flex min-w-0 flex-col border-t bg-muted md:border-t-0 md:border-l">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-1 border-b px-2 py-1.5">
        <div className="flex gap-1">
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
            aria-pressed={showRequest}
            onClick={() => setPreview(true)}
          >
            <BracesIcon /> Request
          </Button>
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
            disabled={!result && !error && !pending}
            aria-pressed={!showRequest}
            onClick={() => setPreview(false)}
          >
            <TerminalIcon />
            Response
          </Button>
        </div>
        <Copy label={showRequest ? "Copy request" : "Copy response"} text={json} />
      </div>
      {!showRequest && (
        <div aria-live="polite" className="grid min-w-0 gap-3 border-b p-4 text-xs tabular-nums">
          {error && (
            <span role="alert" className="wrap-anywhere text-destructive">
              {error.slice(0, 2000)}
            </span>
          )}
          {pending && <span className="text-muted-foreground">Sending…</span>}
          {result && (
            <>
              <div className="flex flex-wrap gap-3">
                <span className={result.status >= 400 ? "text-destructive" : "text-signal-success"}>
                  Status {result.status}
                </span>
                <span>{result.latency} ms</span>
                {result.cost !== undefined && <span>${result.cost}</span>}
              </div>
              <Summary operation={operation} body={result.body} />
            </>
          )}
        </div>
      )}
      {json && <JsonView json={json} />}
      <div className="mt-auto flex items-center gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
        <code>application/json</code>
        {json && (
          <span className="ml-auto tabular-nums">
            {new TextEncoder().encode(json).byteLength.toLocaleString()} bytes
          </span>
        )}
      </div>
    </section>
  );
}

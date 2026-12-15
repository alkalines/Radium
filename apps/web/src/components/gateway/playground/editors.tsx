import { useState } from "react";
import { PlusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

type Question = { id: number; key: string; type: string; instructions: string; criteria: string };
export const firstQuestion: Question = {
  id: 1,
  key: "q1",
  type: "noul",
  instructions: "",
  criteria: "",
};

/** Keep incomplete rows editable, but never silently overwrite duplicate keys. */
export function decisionFields(state: string, rows: Question[]) {
  if (new Set(rows.map((row) => row.key)).size !== rows.length)
    throw new Error("Question keys must be unique.");
  const questions = Object.fromEntries(
    rows.map((row) => {
      const lines = row.criteria.split("\n").filter((line) => line.trim());
      let criteria;
      if (row.type === "score") criteria = lines;
      if (row.type === "choice") {
        const entries = lines.map((line) => {
          const [key, ...description] = line.split(":");
          return [key.trim(), description.join(":").trim() || null];
        });
        criteria = Object.fromEntries(entries);
        if (Object.keys(criteria).length !== entries.length)
          throw new Error("Choice keys must be unique.");
      }
      return [row.key, { type: row.type, instructions: row.instructions, criteria }];
    }),
  );
  return { state, questions };
}

export function DecisionsEditor({
  state,
  setState,
  rows,
  setRows,
}: {
  state: string;
  setState: (value: string) => void;
  rows: Question[];
  setRows: (value: Question[]) => void;
}) {
  const [next, setNext] = useState(() => Math.max(...rows.map((row) => row.id)) + 1);
  return (
    <>
      <label className="grid gap-2">
        <span className="font-medium">State</span>
        <Textarea
          className="min-h-28 resize-y rounded-md border-border bg-background/60 text-sm leading-5"
          value={state}
          onChange={(e) => setState(e.target.value)}
          placeholder="Text to evaluate"
        />
      </label>
      {rows.map((row) => {
        function update(patch: Partial<Question>) {
          setRows(rows.map((item) => (item.id === row.id ? { ...item, ...patch } : item)));
        }
        return (
          <fieldset key={row.id} className="grid min-w-0 gap-2">
            <legend className="mb-2 font-medium">Question</legend>
            <div className="flex gap-2">
              <Input
                aria-label="Question key"
                className="rounded-md border-border bg-background/60 font-mono text-xs md:text-xs"
                value={row.key}
                onChange={(e) => update({ key: e.target.value })}
              />
              <select
                className="rounded-md border bg-background/60 px-2 text-sm"
                aria-label="Question type"
                value={row.type}
                onChange={(e) => update({ type: e.target.value, criteria: "" })}
              >
                {["noul", "choice", "score", "box"].map((type) => (
                  <option key={type}>{type}</option>
                ))}
              </select>
              {rows.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setRows(rows.filter((item) => item.id !== row.id))}
                >
                  Remove
                </Button>
              )}
            </div>
            <Textarea
              className="resize-y rounded-md border-border bg-background/60 text-sm leading-5"
              aria-label="Instructions"
              placeholder="Instructions"
              value={row.instructions}
              onChange={(e) => update({ instructions: e.target.value })}
            />
            {(row.type === "choice" || row.type === "score") && (
              <Textarea
                className="resize-y rounded-md border-border bg-background/60 text-sm leading-5"
                aria-label="Criteria"
                value={row.criteria}
                onChange={(e) => update({ criteria: e.target.value })}
                placeholder={
                  row.type === "choice"
                    ? "key: description, one per line"
                    : "Ordered criteria, one per line"
                }
              />
            )}
          </fieldset>
        );
      })}
      <Button
        variant="ghost"
        size="xs"
        className="w-fit rounded-md text-muted-foreground"
        disabled={rows.length >= 100}
        onClick={() => {
          setRows([...rows, { ...firstQuestion, id: next, key: `q${next}` }]);
          setNext(next + 1);
        }}
      >
        <PlusIcon /> Add question
      </Button>
    </>
  );
}

type FieldRow = { id: number; key: string; type: string; instructions: string; items: string };
export const firstField: FieldRow = {
  id: 1,
  key: "field1",
  type: "text",
  instructions: "",
  items: "text",
};

/** Estimate/forecast fields need bounds, so the form offers the scalar types; JSON covers the rest. */
export function extractionFields(state: string, rows: FieldRow[]) {
  if (new Set(rows.map((row) => row.key)).size !== rows.length)
    throw new Error("Field keys must be unique.");
  const fields = Object.fromEntries(
    rows.map((row) => [
      row.key,
      {
        type: row.type,
        ...(row.instructions ? { instructions: row.instructions } : {}),
        ...(row.type === "list" ? { items: row.items } : {}),
      },
    ]),
  );
  return { state, fields };
}

export function ExtractionsEditor({
  state,
  setState,
  rows,
  setRows,
}: {
  state: string;
  setState: (value: string) => void;
  rows: FieldRow[];
  setRows: (value: FieldRow[]) => void;
}) {
  const [next, setNext] = useState(() => Math.max(...rows.map((row) => row.id)) + 1);
  return (
    <>
      <label className="grid gap-2">
        <span className="font-medium">State</span>
        <Textarea
          className="min-h-28 resize-y rounded-md border-border bg-background/60 text-sm leading-5"
          value={state}
          onChange={(e) => setState(e.target.value)}
          placeholder="Text to extract from"
        />
      </label>
      {rows.map((row) => {
        function update(patch: Partial<FieldRow>) {
          setRows(rows.map((item) => (item.id === row.id ? { ...item, ...patch } : item)));
        }
        return (
          <fieldset key={row.id} className="grid min-w-0 gap-2">
            <legend className="mb-2 font-medium">Field</legend>
            <div className="flex gap-2">
              <Input
                aria-label="Field key"
                className="rounded-md border-border bg-background/60 font-mono text-xs md:text-xs"
                value={row.key}
                onChange={(e) => update({ key: e.target.value })}
              />
              <select
                className="rounded-md border bg-background/60 px-2 font-mono text-sm"
                aria-label="Field type"
                value={row.type}
                onChange={(e) => update({ type: e.target.value })}
              >
                {["text", "number", "date", "time", "datetime", "duration", "list"].map((type) => (
                  <option key={type}>{type}</option>
                ))}
              </select>
              {row.type === "list" && (
                <select
                  className="rounded-md border bg-background/60 px-2 font-mono text-sm"
                  aria-label="List items"
                  value={row.items}
                  onChange={(e) => update({ items: e.target.value })}
                >
                  {["text", "number", "date"].map((type) => (
                    <option key={type}>{type}</option>
                  ))}
                </select>
              )}
              {rows.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setRows(rows.filter((item) => item.id !== row.id))}
                >
                  Remove
                </Button>
              )}
            </div>
            <Textarea
              className="resize-y rounded-md border-border bg-background/60 text-sm leading-5"
              aria-label="Instructions"
              placeholder="Instructions"
              value={row.instructions}
              onChange={(e) => update({ instructions: e.target.value })}
            />
          </fieldset>
        );
      })}
      <Button
        variant="ghost"
        size="xs"
        className="w-fit rounded-md text-muted-foreground"
        disabled={rows.length >= 100}
        onClick={() => {
          setRows([...rows, { ...firstField, id: next, key: `field${next}` }]);
          setNext(next + 1);
        }}
      >
        <PlusIcon /> Add field
      </Button>
    </>
  );
}

export const initialBatch = { input: "", dimensions: "", encoding: "float" };
export function embeddingFields(batch: typeof initialBatch) {
  return {
    input: batch.input.split("\n").filter((line) => line.length > 0),
    dimensions: batch.dimensions ? Number(batch.dimensions) : undefined,
    encoding_format: batch.encoding,
  };
}

export function EmbeddingsEditor({
  batch,
  update,
}: {
  batch: typeof initialBatch;
  update: (value: typeof initialBatch) => void;
}) {
  return (
    <>
      <label className="grid gap-2">
        <span className="text-muted-foreground">
          <span className="font-medium text-foreground">Input</span> · one per line
        </span>
        <Textarea
          className="min-h-40 resize-y rounded-md border-border bg-background/60 text-sm leading-5"
          placeholder="Text to embed"
          value={batch.input}
          onChange={(e) => update({ ...batch, input: e.target.value })}
        />
      </label>
      <div className="flex gap-3">
        <label className="flex-1">
          <span className="font-medium">Dimensions</span>
          <Input
            aria-label="Dimensions"
            className="mt-2 rounded-md border-border bg-background/60 text-xs tabular-nums md:text-xs"
            type="number"
            min={1}
            placeholder="Model default"
            value={batch.dimensions}
            onChange={(e) => update({ ...batch, dimensions: e.target.value })}
          />
        </label>
        <label>
          <span className="font-medium">Encoding</span>
          <select
            className="mt-2 block h-8 w-full rounded-md border bg-background/60 px-2 font-mono"
            value={batch.encoding}
            onChange={(e) => update({ ...batch, encoding: e.target.value })}
          >
            <option>float</option>
            <option>base64</option>
          </select>
        </label>
      </div>
    </>
  );
}

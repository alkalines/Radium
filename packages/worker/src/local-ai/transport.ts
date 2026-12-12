import type { LocalAiErrorCode, LocalAiReport } from "contracts/local-ai/contract";
import type { ServerClient } from "../client.js";
import type { WorkerControlConnection, WorkerNotice } from "../control.js";
import type { WorkerApiOutputs } from "../protocol.js";
import type { Subscription } from "../acp/transport.js";

/*
 * The Worker's local-AI boundary: `worker.localAi.*` as packages/server declares them. Ids are
 * `id`/`commandId`/`clientId`, bytes are base64url strings, and everything the server served is
 * untrusted until `signed.ts` verified it.
 */

type LocalAiOutputs = WorkerApiOutputs["localAi"];

/** A pending command of this Worker (metadata only); its payload comes with the atomic claim. */
export type LocalAiAssignment = LocalAiOutputs["commands"][number];

/** A claimed command: the sealed, signed payload plus the binding facts it is verified against. */
export type LocalAiClaim = NonNullable<LocalAiOutputs["claim"]>;

/** One terminal receipt: a fixed `LOCAL_AI_*` code, plus the engine's bounded output excerpt when captured. */
export interface LocalAiFinishInput {
  commandId: string;
  status: "done" | "failed";
  error?: LocalAiErrorCode;
  /** Bounded, redacted engine output for the failure; never argv, env values, or secrets. */
  detail?: string[];
}

/** The entire authorized server boundary of the local-AI host, replaceable in tests. */
export interface LocalAiTransport {
  commands: Subscription<LocalAiAssignment[]>;
  /** `null`: not this Worker's, or already claimed (the payload was erased on claim). */
  claim(input: { commandId: string }): Promise<LocalAiClaim | null>;
  finish(input: LocalAiFinishInput): Promise<unknown>;
  /** Process-start recovery: commands claimed before a restart fail and are never replayed. */
  recover(): Promise<unknown>;
  /** Bounded observed state; advisory like presence, it never authorizes work. */
  report(input: LocalAiReport): Promise<unknown>;
}

/** Followed commands are re-read this often besides notices, which are best effort. */
const POLL_MS = 30_000;

/**
 * {@link LocalAiTransport} over the control client. Pending commands are read on subscribe, then
 * re-read on the `local-ai` notice, on `sync` and every {@link POLL_MS}; a value is delivered only
 * when it differs from the last one. A failed read delivers nothing: the next notice, `sync` or
 * poll reads again. Mirrors the ACP transport's follow pattern.
 */
export function serverLocalAiTransport(
  client: ServerClient,
  control: Pick<WorkerControlConnection, "onNotice">,
): LocalAiTransport {
  const refreshers = new Set<{ notice: WorkerNotice; refresh(): void }>();
  control.onNotice((notice) => {
    for (const entry of refreshers)
      if (notice === "sync" || notice === entry.notice) entry.refresh();
  });

  function follow<T>(notice: WorkerNotice, read: () => Promise<T>): Subscription<T> {
    return (receive) => {
      let closed = false;
      let reading = false;
      let again = false;
      let last: string | undefined;

      const refresh = async () => {
        if (closed) return;
        // A notice during a read may describe a change the read missed: read once more after it.
        if (reading) {
          again = true;
          return;
        }
        reading = true;
        try {
          do {
            again = false;
            try {
              const value = await read();
              const serialized = JSON.stringify(value);
              if (!closed && serialized !== last) {
                last = serialized;
                receive(value);
              }
            } catch {
              // Transient: the next notice, `sync` or poll reads again.
            }
          } while (again && !closed);
        } finally {
          reading = false;
        }
      };

      const entry = { notice, refresh: () => void refresh() };
      refreshers.add(entry);
      const poll = setInterval(entry.refresh, POLL_MS);
      entry.refresh();
      return () => {
        closed = true;
        clearInterval(poll);
        refreshers.delete(entry);
      };
    };
  }

  const localAi = client.worker.localAi;
  return {
    commands: follow("local-ai", () => localAi.commands.query()),
    claim: (input) => localAi.claim.mutate(input),
    finish: (input) => localAi.finish.mutate(input),
    recover: () => localAi.recover.mutate(),
    report: (input) => localAi.report.mutate(input),
  };
}

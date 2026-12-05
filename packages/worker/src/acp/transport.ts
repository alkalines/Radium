import type { inferRouterInputs } from "@trpc/server";
import type { AcpAgentDefinitionWire } from "contracts/acp/contract";
import type { AppRouter } from "server/trpc";
import type { ServerClient } from "../client.js";
import type { WorkerControlConnection, WorkerNotice } from "../control.js";
import type { WorkerApiOutputs } from "../protocol.js";

/*
 * The Worker's ACP boundary: `worker.acp.*` and the Worker's Gateway procedures as packages/server
 * declares them. Ids are `id`/`chatId`/`commandId`/`interactionId`, bytes are base64url strings,
 * and everything the server serves is untrusted until `signed.ts` verified it.
 */

type AcpOutputs = WorkerApiOutputs["acp"];
type AcpInputs = inferRouterInputs<AppRouter>["worker"]["acp"];

/** A pending command of this Worker (metadata only); its payload comes with the atomic claim. */
export type AcpAssignment = AcpOutputs["commands"][number];

/**
 * A claimed command: the sealed, signed payload plus the binding facts it is verified against.
 * Execution must never be repeated merely because receipt delivery fails.
 */
export type AcpClaim = NonNullable<AcpOutputs["claim"]>;

/** A warm Session (someone watches it): metadata only, never transcript content. */
export type AcpWarmSession = AcpOutputs["warmSessions"][number];

/** An answered interaction waiting to be relayed to the agent, sealed to this Worker. */
export type AcpAnsweredInteraction = AcpOutputs["answered"][number];

/** A chat's current key epoch as the server stores it; the Worker verifies the signatures. */
export type AcpChatKey = NonNullable<AcpOutputs["chatKey"]>;

/** An epoch's frame capsule (to the chat key) and the Worker's signature over it. */
export type AcpEpochCapsule = AcpInputs["startEpoch"]["capsule"];

/** One sealed frame of an epoch. */
export type AcpFrameInput = AcpInputs["appendFrames"]["frames"][number];

/** An interaction request sealed to the chat key and signed by the Worker; `kind` is plaintext. */
export type AcpSealedRequest = AcpInputs["openInteraction"]["sealed"];

/** A lifecycle patch on the wire: titles and errors only sealed, no config or commands. */
export type AcpSessionPatch = AcpInputs["updateSession"]["patch"];

/** This Worker's Gateway access and its current key id. */
export type AcpGatewayState = WorkerApiOutputs["gatewayState"];

/**
 * Server state the host follows: `receive` gets the first read and then every changed value until
 * the returned function unsubscribes.
 */
export type Subscription<T> = (receive: (value: T) => void) => () => void;

/** The entire authorized server boundary of the ACP host, replaceable in tests. */
export interface AcpTransport {
  gatewayState: Subscription<AcpGatewayState>;
  definitions: Subscription<AcpAgentDefinitionWire[]>;
  commands: Subscription<AcpAssignment[]>;
  warmSessions: Subscription<AcpWarmSession[]>;
  answered: Subscription<AcpAnsweredInteraction[]>;
  mintGatewayKey(): Promise<WorkerApiOutputs["mintGatewayKey"]>;
  gatewayModels(): Promise<AcpOutputs["gatewayModels"]>;
  /** `null`: not this Worker's, or already claimed. */
  claim(input: AcpInputs["claim"]): Promise<AcpClaim | null>;
  /** Terminal receipt; `error` is a fixed `ACP_WORKER_ERROR_CODES` value, never free text. */
  finish(input: AcpInputs["finish"]): Promise<unknown>;
  /** Retries with the same `requestKey` return the same interaction. */
  openInteraction(input: AcpInputs["openInteraction"]): Promise<{ interactionId: string }>;
  resolveInteraction(input: AcpInputs["resolveInteraction"]): Promise<unknown>;
  /** Answered → pending again, answer cleared: the Worker refused the answer it was given. */
  reopenInteraction(input: AcpInputs["reopenInteraction"]): Promise<unknown>;
  /** Current chat key epoch of a chat the Worker serves; `null` when the chat has none. */
  chatKey(input: AcpInputs["chatKey"]): Promise<AcpChatKey | null>;
  /**
   * `accepted: false` while nobody watches. A retry must send identical capsule bytes; tRPC
   * `CONFLICT` means the epoch is stale or was opened with other bytes: open a higher one.
   */
  startEpoch(input: AcpInputs["startEpoch"]): Promise<{ accepted: boolean }>;
  /** `cold`: stop relaying; `restart`: open a new epoch with a snapshot. */
  appendFrames(input: AcpInputs["appendFrames"]): Promise<AcpOutputs["appendFrames"]>;
  updateSession(input: AcpInputs["updateSession"]): Promise<unknown>;
  /** Replaces this Worker's agent catalog; returns every agent's stored defaults. */
  reportAgents(input: AcpInputs["reportAgents"]): Promise<AcpOutputs["reportAgents"]>;
  knownSessions(input: AcpInputs["knownSessions"]): Promise<AcpOutputs["knownSessions"]>;
  syncSessions(input: AcpInputs["syncSessions"]): Promise<unknown>;
  /** Process-start recovery: commands claimed before a restart fail and are never replayed. */
  recover(): Promise<unknown>;
}

/** Followed state is re-read this often besides notices, which are best effort. */
const POLL_MS = 30_000;

/**
 * {@link AcpTransport} over the control client. Followed state (commands, warm Sessions, answers,
 * definitions, Gateway state) is read on subscribe, then re-read on its downlink notice, on `sync`
 * and every {@link POLL_MS}; a value is delivered only when it differs from the last one. A failed
 * read delivers nothing: the next notice, `sync` or poll reads again.
 */
export function serverAcpTransport(
  client: ServerClient,
  control: Pick<WorkerControlConnection, "onNotice">,
): AcpTransport {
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

  const acp = client.worker.acp;
  return {
    gatewayState: follow("gateway", () => client.worker.gatewayState.query()),
    definitions: follow("acp-definitions", () => acp.definitions.query()),
    commands: follow("acp-commands", () => acp.commands.query()),
    warmSessions: follow("acp-warm", () => acp.warmSessions.query()),
    answered: follow("acp-answers", () => acp.answered.query()),
    mintGatewayKey: () => client.worker.mintGatewayKey.mutate(),
    gatewayModels: () => acp.gatewayModels.query(),
    claim: (input) => acp.claim.mutate(input),
    finish: (input) => acp.finish.mutate(input),
    openInteraction: (input) => acp.openInteraction.mutate(input),
    resolveInteraction: (input) => acp.resolveInteraction.mutate(input),
    reopenInteraction: (input) => acp.reopenInteraction.mutate(input),
    chatKey: (input) => acp.chatKey.query(input),
    startEpoch: (input) => acp.startEpoch.mutate(input),
    appendFrames: (input) => acp.appendFrames.mutate(input),
    updateSession: (input) => acp.updateSession.mutate(input),
    reportAgents: (input) => acp.reportAgents.mutate(input),
    knownSessions: (input) => acp.knownSessions.query(input),
    syncSessions: (input) => acp.syncSessions.mutate(input),
    recover: () => acp.recover.mutate(),
  };
}

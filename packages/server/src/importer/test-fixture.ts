import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";

import secretFixture from "platform/secrets/fixtures/convex-secret-store-rows.json";
const OWNERSHIP_STEPS = [
  "workspacesFromBalances",
  "workspacesFromSettings",
  "mcpServersToWorkspaces",
  "workspaceConfigurations",
  "workspaceCredentials",
  "apiKeysFromKeys",
  "chatroomSettingsToWorkspaces",
  "chatsToWorkspaces",
  "completionsToWorkspaces",
  "tracesToWorkspaces",
  "spansToWorkspaces",
] as const;
import { crc32 } from "./zip";

/**
 * Synthetic `convex export` archives for importer tests: a minimal stored/deflated ZIP writer
 * (the exports the importer reads are Deflate; stored entries exercise the other method), the
 * lossless-export encoding (`{"$bytes": …}`), and one complete, valid export covering every
 * mapped table. Test support only; production code never imports this module.
 */

export type ZipEntryInput = { name: string; data: Uint8Array | string; deflate?: boolean };

const encoder = new TextEncoder();

/** Builds a ZIP archive in memory (no ZIP64: test archives are tiny). */
export function buildExportZip(entries: ZipEntryInput[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array) => {
    chunks.push(bytes);
    offset += bytes.byteLength;
  };
  const head = (size: number) => {
    const buffer = new ArrayBuffer(size);
    return { view: new DataView(buffer), bytes: new Uint8Array(buffer) };
  };

  for (const entry of entries) {
    const data = typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const nameBytes = encoder.encode(entry.name);
    const stored = entry.deflate ? deflateRawSync(data) : data;
    const method = entry.deflate ? 8 : 0;
    const crc = crc32(data);
    const localOffset = offset;

    const local = head(30);
    local.view.setUint32(0, 0x04034b50, true);
    local.view.setUint16(4, 20, true);
    local.view.setUint16(8, method, true);
    local.view.setUint32(14, crc, true);
    local.view.setUint32(18, stored.byteLength, true);
    local.view.setUint32(22, data.byteLength, true);
    local.view.setUint16(26, nameBytes.byteLength, true);
    push(local.bytes);
    push(nameBytes);
    push(stored);

    const record = head(46);
    record.view.setUint32(0, 0x02014b50, true);
    record.view.setUint16(4, 20, true);
    record.view.setUint16(6, 20, true);
    record.view.setUint16(10, method, true);
    record.view.setUint32(16, crc, true);
    record.view.setUint32(20, stored.byteLength, true);
    record.view.setUint32(24, data.byteLength, true);
    record.view.setUint16(28, nameBytes.byteLength, true);
    record.view.setUint32(42, localOffset, true);
    central.push(record.bytes);
    central.push(nameBytes);
  }

  const directoryOffset = offset;
  let directorySize = 0;
  for (const chunk of central) {
    push(chunk);
    directorySize += chunk.byteLength;
  }
  const end = head(22);
  end.view.setUint32(0, 0x06054b50, true);
  end.view.setUint16(8, entries.length, true);
  end.view.setUint16(10, entries.length, true);
  end.view.setUint32(12, directorySize, true);
  end.view.setUint16(20, 0, true);
  end.view.setUint32(16, directoryOffset, true);
  push(end.bytes);

  const out = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** Encodes bytes the way the lossless export format does. */
export function B(bytes: Uint8Array): { $bytes: string } {
  return { $bytes: Buffer.from(bytes).toString("base64") };
}

function row(id: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { _id: id, _creationTime: 1764200000, ...fields };
}

const MS = 1764200000000;
const keyBytes = (seed: number) => new Uint8Array(32).fill(seed);

/** The Secret Store fixture rows (id-assigned) and their KEK string, from `secrets/fixtures`. */
export function secretFixtureRows(): { keys: string; rows: Record<string, unknown>[] } {
  return {
    keys: secretFixture.keys,
    rows: secretFixture.rows.map((entry, index) => ({
      _id: `fixture-secret-${index}`,
      _creationTime: 1764200000,
      ...entry.row,
    })),
  };
}

export function secretFixturePlaintexts(): string[] {
  return secretFixture.rows.map((entry) => entry.plaintext);
}

/** Stored files of the valid fixture: one chat attachment envelope, one large telemetry envelope. */
export function validStorage(): Record<string, Uint8Array> {
  return {
    storagefile1: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    storageblob2: new Uint8Array([9, 9, 9, 9]),
  };
}

/** One complete post-cutover export: owner + member, keyed workspace, sealed chat, telemetry. */
export function validTables(): Record<string, Record<string, unknown>[]> {
  const secrets = secretFixtureRows();
  const sealedNameBox = B(new Uint8Array([1, 2, 3, 4]));
  return {
    "migrations:migrations": OWNERSHIP_STEPS.map((step, index) =>
      row(`mig-${index}`, {
        name: `migrations:${step}`,
        cursor: null,
        isDone: true,
        processed: 1,
        latestStart: MS,
      }),
    ),
    e2ee_migration_state: [
      row("state1", {
        key: "global",
        frozen: false,
        generation: 3,
        cutoverComplete: true,
        custodyState: "ended",
        custodyWrites: 0,
      }),
    ],
    "betterAuth:user": [
      row("userowner", {
        name: "Owner",
        email: "owner@example.com",
        emailVerified: true,
        createdAt: MS,
        updatedAt: MS,
      }),
      row("usermember", {
        name: "Member",
        email: "member@example.com",
        emailVerified: true,
        createdAt: MS,
        updatedAt: MS,
      }),
    ],
    "betterAuth:account": [
      row("account1", {
        accountId: "userowner",
        providerId: "credential",
        userId: "userowner",
        registrationRecord: "opaque-registration-record",
        opaqueCredentialVersion: "v1",
        opaqueKeyStretching: "rfc-recommended",
        createdAt: MS,
        updatedAt: MS,
      }),
    ],
    "betterAuth:session": [
      row("session1", {
        expiresAt: 4102444800000,
        token: "session-token-1",
        userId: "userowner",
        createdAt: MS,
        updatedAt: MS,
      }),
      row("session2", {
        expiresAt: 1000000000000,
        token: "session-token-2",
        userId: "userowner",
        createdAt: MS,
        updatedAt: MS,
      }),
    ],
    "betterAuth:verification": [
      row("verification1", {
        identifier: "reset-token",
        value: "reset-value",
        expiresAt: 4102444800000,
        createdAt: MS,
        updatedAt: MS,
      }),
    ],
    authors: [row("author1", { slug: "openai", name: "OpenAI" })],
    models: [
      row("model1", {
        name: "GPT Test",
        slug: "openai/gpt-test",
        author: "author1",
        launch_date: 1700000000000,
        type: "chat",
        description: "A test model",
        reasoning: true,
        features: {},
        architecture: {
          input_modalities: ["text"],
          output_modalities: ["text"],
          tokenizer: "GPT",
        },
      }),
    ],
    workspaces: [
      row("ws1", {
        ownerType: "user",
        ownerId: "userowner",
        name: "Workspace",
        color: "red",
        keyEpoch: 1,
        legacyContent: {
          kind: "workspace_member",
          keyId: "member-key-1",
          epoch: 1,
          box: sealedNameBox,
        },
      }),
    ],
    workspace_members: [row("member1", { workspace: "ws1", userId: "usermember", role: "member" })],
    workspace_settings: [
      row("settings1", {
        workspace: "ws1",
        defaultModel: "openai/gpt-test",
        enableChainOfThought: false,
        builtinToolSets: ["web"],
        disabledBuiltinToolSets: [],
        mcpServers: ["mcp1"],
      }),
    ],
    projects: [
      row("proj1", {
        workspace: "ws1",
        userId: "userowner",
        name: "Project",
        color: "blue",
        folders: [{ workerId: "oldworker", directory: "/tmp/proj" }],
        defaultWorkerId: "oldworker",
        legacyContent: {
          kind: "workspace_member",
          keyId: "member-key-1",
          epoch: 1,
          box: B(new Uint8Array([9, 9])),
        },
      }),
    ],
    user_preferences: [
      row("prefs1", {
        userId: "userowner",
        pinnedModels: ["openai/gpt-test"],
        hiddenModels: [],
      }),
    ],
    e2ee_identities: [
      row("identity1", {
        userId: "userowner",
        keyId: "owner-key-1",
        suite: 1,
        encryptionPublicKey: B(keyBytes(1)),
        signingPublicKey: B(keyBytes(2)),
        secrets: B(keyBytes(3)),
        selfSignature: B(keyBytes(4)),
        recoveryWrapper: B(keyBytes(5)),
        status: "active",
        createdAt: MS,
      }),
    ],
    e2ee_key_bundles: [
      row("bundle1", {
        userId: "userowner",
        credentialVersion: "v1",
        identity: "identity1",
        passwordWrapper: B(keyBytes(6)),
        createdAt: MS,
      }),
    ],
    e2ee_trust_stores: [
      row("trust1", {
        userId: "userowner",
        version: 1,
        envelope: B(keyBytes(7)),
        updatedAt: MS,
      }),
    ],
    e2ee_workspace_epochs: [
      row("wsepoch1", {
        workspace: "ws1",
        epoch: 1,
        suite: 1,
        memberKeyId: "member-key-1",
        memberPublicKey: B(keyBytes(8)),
        ownerKeyId: "owner-key-1",
        ownerPublicKey: B(keyBytes(9)),
        createdBy: "userowner",
        createdAt: MS,
      }),
    ],
    e2ee_workspace_grants: [
      row("grant1", {
        workspace: "ws1",
        epoch: 1,
        purpose: "member",
        userId: "usermember",
        recipientKeyId: "member-identity-key",
        granterUserId: "userowner",
        granterKeyId: "owner-key-1",
        sealed: B(keyBytes(10)),
        signature: B(keyBytes(11)),
        createdAt: MS,
      }),
    ],
    e2ee_rosters: [
      row("roster1", {
        workspace: "ws1",
        version: 1,
        body: B(keyBytes(12)),
        signature: B(keyBytes(13)),
        signerKeyId: "owner-key-1",
        createdAt: MS,
      }),
    ],
    providers: [
      row("catalogueopenai", {
        slug: "openai",
        name: "OpenAI",
        npm: "@ai-sdk/openai",
        env: ["OPENAI_API_KEY"],
        models: [],
      }),
    ],
    workspace_configurations: [
      row("config1", {
        workspace: "ws1",
        provider: "openai",
        enabled: true,
        active: true,
        snapshot: {
          slug: "openai",
          name: "OpenAI",
          npm: "@ai-sdk/openai",
          env: ["OPENAI_API_KEY"],
          models: [{ id: "openai/gpt-test", name: "GPT Test" }],
        },
      }),
    ],
    workspace_credentials: [
      row("cred1", {
        workspace: "ws1",
        provider: "openai",
        preview: { OPENAI_API_KEY: "sk-…1234" },
      }),
      row("cred2", {
        workspace: "ws1",
        provider: "openai",
        preview: { OPENAI_API_KEY: "sk-…5678" },
        label: "Second",
        secretName: "cred2",
      }),
    ],
    credential_limits: [
      row("limits2", {
        workspace: "ws1",
        provider: "openai",
        credential: "cred2",
        meters: [],
        updatedAt: MS,
        alerts: [],
      }),
    ],
    api_keys: [
      row("key1", {
        workspace: "ws1",
        name: "Main",
        hash: "hash-main",
        preview: "rad-sk-…aB12",
      }),
      row("workerkey1", {
        workspace: "ws1",
        name: "Worker",
        hash: "hash-worker",
        worker: "oldworker",
      }),
    ],
    mcp_servers: [
      row("mcp1", {
        workspace: "ws1",
        userId: "userowner",
        name: "Docs",
        url: "https://example.com/mcp",
        transport: "http",
        auth: { type: "bearer" },
        preview: { token: "tök…" },
        codeMode: true,
      }),
    ],
    aisdk_chats: [
      row("chat1", {
        userId: "userowner",
        workspace: "ws1",
        scope: "shared",
        project: "proj1",
        e2eeId: "chat-e2ee-1",
        keyEpoch: 1,
        sealedTitle: { epoch: 1, box: B(new Uint8Array([7, 7, 7])) },
        tools: { builtinToolSets: ["web"], mcpServers: ["mcp1"] },
        worker: {
          workerId: "oldworker",
          directory: "/tmp/proj",
          tools: ["bash"],
          grant: {
            tools: ["read"],
            issuedAt: MS,
            signature: B(new Uint8Array(64).fill(7)),
            signerKeyId: "owner-key-1",
          },
        },
        pinnedAt: MS,
        lastInteractionAt: MS,
      }),
    ],
    chat_members: [
      row("chatmember1", {
        chat: "chat1",
        workspace: "ws1",
        userId: "usermember",
        lastInteractionAt: MS,
      }),
    ],
    e2ee_capsules: [
      row("capsule1", {
        chat: "chat1",
        capsuleId: "capsule-1",
        chatEpoch: 1,
        capsule: B(new Uint8Array([5, 5])),
      }),
    ],
    chat_messages: [
      row("message1", {
        chat: "chat1",
        position: 0,
        messageId: "msg-1",
        revision: 1,
        sealed: { capsuleId: "capsule-1", envelope: B(new Uint8Array([8, 8, 8])) },
      }),
    ],
    e2ee_chat_keys: [
      row("chatkey1", {
        chat: "chat1",
        workspace: "ws1",
        epoch: 1,
        keyId: "chat-key-1",
        suite: 1,
        publicKey: B(keyBytes(14)),
        signerUserId: "userowner",
        signerKeyId: "owner-key-1",
        signature: B(keyBytes(15)),
        bindingSignature: B(keyBytes(16)),
        bindingMembers: ["userowner"],
        createdAt: MS,
      }),
    ],
    e2ee_chat_key_wraps: [
      row("wrap1", {
        chat: "chat1",
        workspace: "ws1",
        chatEpoch: 1,
        recipient: "identity",
        userId: "usermember",
        recipientKeyId: "member-identity-key",
        sealed: B(keyBytes(17)),
      }),
    ],
    chat_files: [
      row("file1", {
        workspace: "ws1",
        userId: "userowner",
        storageId: "storagefile1",
        url: "https://convex.example.invalid/api/storage/storagefile1",
        mediaType: "text/plain",
        size: 8,
        chat: "chat1",
        fileId: "file-1",
        capsule: B(new Uint8Array(48).fill(3)),
        chatEpoch: 1,
        e2eeParent: "chat-e2ee-1",
      }),
    ],
    chat_completions: [
      row("completion1", {
        chatId: "chat1",
        userId: "userowner",
        bill: { workspace: "ws1", apiKey: "key1" },
        request: {
          provider: "openai",
          credential: "cred1",
          byok: true,
          model: "model1",
          streamed: false,
          canceled: false,
        },
        response: {
          genId: "gen1",
          providerGenId: "pgen1",
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            completion_tokens_details: { reasoning_tokens: 2 },
            prompt_tokens_details: {
              cached_tokens: 3,
              written_cache_tokens: 1,
              written_cache_tokens_1h: 0,
            },
          },
          pricing: {
            prompt_tokens: 0.001,
            completion_tokens: 0.002,
            prompt_tokens_details: {},
            estimatedCost: 0.003,
            cost: 0.003,
          },
          ttft: 100,
          gen_time: 250,
          finish_reason: "stop",
        },
      }),
    ],
    limit_events: [
      row("limitevent1", {
        workspace: "ws1",
        kind: "limit_low",
        provider: "openai",
        providerName: "OpenAI",
        credential: "cred2",
        credentialName: "Second",
        message: "Low balance",
        snapshot: { meters: [] },
        settings: {},
        occurredAt: MS,
      }),
    ],
    notifications: [
      row("notification1", {
        userId: "userowner",
        workspace: "ws1",
        kind: "session_finished",
        title: "Done",
        body: "generic",
        sealed: { keyId: "owner-key-1", box: B(new Uint8Array([4, 4])) },
        chat: "chat1",
        createdAt: MS,
      }),
    ],
    push_subscriptions: [
      row("pushsub1", {
        userId: "userowner",
        endpoint: "https://push.example.invalid/abc",
        p256dh: "p256dh-value",
        auth: "auth-value",
        label: "Browser",
        createdAt: MS,
      }),
    ],
    telemetry_blobs: [
      row("blob1", {
        workspace: "ws1",
        hash: "hash-blob-1",
        kind: "message",
        size: 10,
        sealed: {
          epoch: 1,
          requestId: "req-1",
          capsule: B(new Uint8Array([6])),
          envelope: B(new Uint8Array([6, 6])),
        },
      }),
      row("blob2", {
        workspace: "ws1",
        hash: "hash-blob-2",
        kind: "message",
        size: 20,
        sealed: {
          epoch: 1,
          requestId: "req-1",
          capsule: B(new Uint8Array([6])),
        },
        storage: "storageblob2",
      }),
      row("blob3", {
        workspace: "ws1",
        hash: "hash-blob-3",
        kind: "params",
        size: 5,
      }),
      row("bloblegacy", {
        workspace: "ws1",
        hash: "hash-legacy",
        kind: "legacy",
        size: 5,
        content: "{}",
      }),
      row("blobtoolset", {
        workspace: "ws1",
        hash: "hash-toolset",
        kind: "toolset",
        size: 2,
        sealed: {
          epoch: 1,
          requestId: "req-1",
          capsule: B(new Uint8Array([6])),
          envelope: B(new Uint8Array([6, 6, 6])),
        },
      }),
    ],
    telemetry_toolset_tools: [
      row("toolsetrow1", {
        workspace: "ws1",
        toolset: "blobtoolset",
        tool: "blob1",
        position: 0,
      }),
    ],
    telemetry_nodes: [
      row("node1", {
        workspace: "ws1",
        hash: "node-hash-1",
        blob: "blob1",
        depth: 1,
        origin: "input",
      }),
      row("node2", {
        workspace: "ws1",
        hash: "node-hash-2",
        parent: "node1",
        blob: "blob2",
        depth: 2,
        origin: "output",
      }),
    ],
    telemetry_sessions: [
      row("telemsession1", {
        workspace: "ws1",
        key: "session-key-1",
        chatId: "chat1",
        startedAt: MS,
      }),
    ],
    telemetry_requests: [
      row("telemreq1", {
        workspace: "ws1",
        requestId: "req-1",
        source: "chatroom",
        apiKey: "key1",
        userId: "userowner",
        chatId: "chat1",
        session: "telemsession1",
        model: "openai/gpt-test",
        provider: "openai",
        credential: "cred1",
        stream: false,
        status: "ok",
        startedAt: MS,
        endedAt: MS + 300,
        durationMs: 300,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        attempts: [
          {
            provider: "openai",
            credential: "cred1",
            startedAt: MS,
            durationMs: 280,
            outcome: "ok",
            message: "upstream said something",
          },
        ],
        input: "node1",
        output: "node2",
        system: "blob3",
        recordsInputs: true,
        recordsOutputs: true,
        lineage: { kind: "root" },
      }),
    ],
    telemetry_destinations: [
      row("dest1", {
        workspace: "ws1",
        kind: "webhook",
        name: "Hook",
        endpoint: "https://example.com/hook",
        secretName: "fixture-secret-2",
        enabled: true,
        privacyMode: false,
        samplingRate: 1,
        includeApiKeys: [],
        excludeApiKeys: [],
      }),
    ],
    acp_agents: [
      row("acpagent1", {
        workspace: "ws1",
        agentId: "codex",
        name: "Codex",
        command: "codex-acp",
        args: [],
        env: [],
        enabled: true,
        source: "custom",
        authorization: {
          issuedAt: MS,
          signerKeyId: "owner-key-1",
          signature: B(keyBytes(18)),
        },
        updatedAt: MS,
      }),
      row("acpagent2", {
        workspace: "ws1",
        agentId: "unsigned-agent",
        name: "Unsigned",
        command: "unsigned-acp",
        args: [],
        env: [],
        enabled: true,
        source: "custom",
        updatedAt: MS,
      }),
    ],
    acp_model_prices: [
      row("price1", {
        workspace: "ws1",
        agentId: "codex",
        model: "gpt-x",
        name: "GPT X",
        queued: false,
      }),
    ],
    acp_usage: [
      row("acpusage1", {
        workspace: "ws1",
        chat: "chat1",
        worker: "oldworker",
        agentId: "codex",
        command: "cmd-1",
        userId: "userowner",
        startedAt: MS,
        endedAt: MS + 1000,
        pricing: { status: "priced", cost: 0.01 },
      }),
    ],
    "secretStore:secrets": secrets.rows,
    "secretStore:secretEvents": [
      row("secretevent1", {
        secretId: "fixture-secret-0",
        namespace: "workspace:jx7abc123:provider:openai",
        name: "openai",
        type: "created",
      }),
    ],
    "logging:events": [
      row("logevent1", {
        version: 1,
        level: "info",
        event: "test.event",
        source: "frontend",
        product: "radium",
        timestamp: MS,
        metadata: { key: "value" },
        correlation: { requestId: "req-1" },
        actorId: "userowner",
        receivedAt: MS,
      }),
    ],
    // Not carried by the new schema; present to prove they are counted, not imported.
    balances: [row("balance1", { credits: 0, userId: "userowner" })],
    chat_frames: [
      row("frame1", {
        chat: "chat1",
        stream: "s",
        seqFrom: 0,
        seqTo: 1,
        format: "acp",
        kind: "update",
        payload: "{}",
      }),
    ],
    "workerIdentity:workers": [
      row("oldworker", {
        workspaceId: "ws1",
        name: "Test Worker",
        capabilities: ["bash"],
        status: "active",
        identityEpoch: 1,
      }),
    ],
    "workerIdentity:keys": [
      row("workerkey-identity1", {
        workerId: "oldworker",
        publicKey: {
          algorithm: "ES256",
          material: JSON.stringify({
            kty: "EC",
            crv: "P-256",
            x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            y: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          }),
          thumbprint: "thumb-oldworker",
        },
      }),
    ],
    "workerIdentity:enrollments": [
      row("enroll1", {
        workspaceId: "ws1",
        tokenHash: "a".repeat(64),
        name: "Test Worker",
        capabilities: ["bash"],
        expiresAt: MS + 3600000,
        state: "completed",
        completion: { workerId: "oldworker", keyId: "workerkey-identity1", requestId: "req-1" },
      }),
    ],
    worker_enrollments: [row("appenroll1", { workspace: "ws1", componentEnrollmentId: "enroll1" })],
    worker_presence: [
      row("presence1", {
        workspace: "ws1",
        workerId: "oldworker",
        lastSeenAt: MS,
        tempDirectory: "/tmp/worker",
      }),
    ],
    worker_gateway: [
      row("wgw1", {
        workspace: "ws1",
        worker: "oldworker",
        access: "active",
        telemetry: "workspace",
        key: "workerkey1",
        updatedAt: MS,
      }),
    ],
    e2ee_worker_keys: [
      row("workerkey-e2ee1", {
        workspace: "ws1",
        workerId: "oldworker",
        keyId: "worker-key-1",
        suite: 1,
        encryptionPublicKey: B(keyBytes(19)),
        signingPublicKey: B(keyBytes(20)),
        selfSignature: B(keyBytes(21)),
        pairingMac: B(keyBytes(22)),
        pairingId: "pairing-1",
        createdAt: MS,
      }),
    ],
    e2ee_worker_pairings: [
      row("pairingrow1", {
        workspace: "ws1",
        pairingId: "pairing-1",
        ownerUserId: "userowner",
        workerId: "oldworker",
        sealedSecret: B(keyBytes(23)),
        expiresAt: MS + 86400000,
      }),
    ],
    acp_sessions: [
      row("acpsession1", {
        chat: "chat1",
        workspace: "ws1",
        worker: "oldworker",
        agentId: "codex",
        cwd: "/tmp",
        status: "idle",
        epoch: 1,
        warm: false,
        updatedAt: MS,
      }),
    ],
  };
}

/** Serializes tables + stored files into one export ZIP (Deflate for the JSONL, stored files raw). */
export function buildConvexExport(
  tables: Record<string, Record<string, unknown>[]>,
  storage: Record<string, Uint8Array> = {},
): Uint8Array {
  const entries: ZipEntryInput[] = [];
  for (const [table, rows] of Object.entries(tables)) {
    const path = table.includes(":")
      ? `_components/${table.replace(":", "/")}/documents.jsonl`
      : `${table}/documents.jsonl`;
    const text = rows.map((entry) => JSON.stringify(entry)).join("\n");
    entries.push({ name: path, data: text === "" ? "" : `${text}\n`, deflate: true });
  }
  const storedIds = Object.keys(storage);
  if (storedIds.length > 0) {
    const meta = storedIds.map((id) => {
      const bytes = storage[id]!;
      return JSON.stringify({
        _id: id,
        _creationTime: 1764200000,
        sha256: createHash("sha256").update(bytes).digest("base64"),
        size: bytes.byteLength,
        contentType: "application/octet-stream",
      });
    });
    entries.push({ name: "_storage/documents.jsonl", data: `${meta.join("\n")}\n` });
    for (const id of storedIds) {
      entries.push({ name: `_storage/${id}.bin`, data: storage[id]! });
    }
  }
  return buildExportZip(entries);
}

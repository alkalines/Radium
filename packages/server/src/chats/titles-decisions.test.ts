import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { eq } from "drizzle-orm";
import type { Server } from "bun";

import { chats } from "platform/db/schema/chats";
import { telemetryBlobs, telemetryRequests } from "observability/db/schema/telemetry";
import { createApp } from "../http/app";
import type { Database } from "platform/ports/types";
import { getTestServices } from "../test/auth";
import { createKeyedChat, keyedTeam, type KeyedTeam } from "../test/chats";

/**
 * Decisions-title generation end to end (`chats.regenerateTitle`) against a fake OpenRouter
 * upstream: extraction titles seal like LLM titles, extraction failures fall back to the LLM
 * path, and title traffic is captured under the turn's chat-attributed flags.
 */
type Mode = "ok" | "guess" | "error" | "nulls";
const modes = new Map<string, Mode>();
const extractionStates: string[] = [];
let chatHits = 0;
let upstream: Server<undefined>;
let db: Database;

function sseTitleFrames(): string {
  const frame = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "upstream-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "upstream-chat",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return (
    frame({ content: '{"emoji":"💬","title":"Fall' }, null) +
    frame({ content: 'back Title"}' }, null) +
    frame({}, "stop") +
    "data: [DONE]\n\n"
  );
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname.endsWith("/alpha/extractions")) {
        const body = (await request.json()) as { state?: string; model?: string };
        extractionStates.push(body.state ?? "");
        const mode = modes.get(key) ?? "error";
        if (mode === "error") {
          return Response.json({ error: { message: "down" } }, { status: 503 });
        }
        let answers: Record<string, unknown>;
        if (mode === "ok") {
          answers = {
            title: { type: "text", value: "Blank Checkout", confidence: 0.99 },
            emoji: { type: "text", value: "🛒", confidence: 0.9 },
          };
        } else if (mode === "guess") {
          answers = {
            title: { type: "text", value: null, guess: "Guessed Title" },
            emoji: { type: "text", value: null, guess: "🧾" },
          };
        } else {
          answers = {
            title: { type: "text", value: null },
            emoji: { type: "text", value: null },
          };
        }
        return Response.json({
          id: "gen-dec-1",
          model: body.model ?? "unknown",
          provider: "Fake",
          answers,
          usage: { input_tokens: 42, output_tokens: 0, cost: 0.00001 },
        });
      }
      if (request.method === "POST" && url.pathname.endsWith("/chat/completions")) {
        chatHits++;
        await request.json().catch(() => undefined);
        return new Response(sseTitleFrames(), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ error: { message: "not found" } }, { status: 404 });
    },
  });
  db = (await getTestServices()).ports.db;
  // Ensure the app composition exists in this process (services are process-cached).
  createApp(getTestServices);
});

afterAll(() => upstream.stop(true));

function model(slug: string, type: "chat" | "decisions"): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type,
      description: "Test model",
      reasoning: false,
      features: {},
      architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
      author: { name: "Test Author", slug: "test-author" },
    },
    provider: {
      model: slug,
      context: 128_000,
      max_output: 4096,
      pricing: { input: "0.000001", output: "0.000002" },
      supported_parameters: ["tools"],
      moderated: false,
    },
  };
}

type Setup = {
  team: KeyedTeam;
  decisionsSlug: string;
  chatSlug: string;
};

async function setupWorkspace(mode: Mode, captureChatroomContent?: boolean): Promise<Setup> {
  const team = await keyedTeam();
  const decisionsSlug = `dec-${crypto.randomUUID()}`;
  const chatSlug = `chat-${crypto.randomUUID()}`;
  await team.owner.caller.gateway.providers.import({
    workspace: team.workspace,
    provider: {
      slug: "p",
      name: "Fake",
      npm: "@openrouter/ai-sdk-provider",
      env: ["API_KEY"],
      api: `http://127.0.0.1:${upstream.port}/api/v1`,
    },
    models: [model(decisionsSlug, "decisions"), model(chatSlug, "chat")],
  });
  const key = `sk-${crypto.randomUUID()}`;
  modes.set(key, mode);
  await team.owner.caller.gateway.credentials.create({
    workspace: team.workspace,
    provider: "p",
    values: { API_KEY: key },
  });
  await team.owner.caller.gateway.models.setTitleDecisionsModel({
    workspace: team.workspace,
    model: decisionsSlug,
  });
  await team.owner.caller.gateway.models.setTitleModel({
    workspace: team.workspace,
    model: chatSlug,
  });
  if (captureChatroomContent !== undefined) {
    await team.owner.caller.telemetry.setSettings({
      workspace: team.workspace,
      enabled: true,
      recordInputs: true,
      recordOutputs: true,
      recordChatroomContent: captureChatroomContent,
    });
  }
  return { team, decisionsSlug, chatSlug };
}

async function chatRow(chatId: string) {
  const [row] = await db.select().from(chats).where(eq(chats.id, chatId));
  return row!;
}

async function telemetryOf(workspace: string) {
  return await db
    .select()
    .from(telemetryRequests)
    .where(eq(telemetryRequests.workspaceId, workspace));
}

const PROMPT = "Please help me fix the blank checkout page after payment";

describe("decisions titles", () => {
  test("extraction title seals without the chat upstream, and the prompt never rests in plaintext", async () => {
    const setup = await setupWorkspace("ok", true);
    const { member, workspace } = setup.team;
    const chat = await createKeyedChat(setup.team, member, "personal");
    const chatsBefore = chatHits;

    await member.caller.chats.regenerateTitle({ chatId: chat.id, prompt: PROMPT });

    expect(extractionStates).toContain(PROMPT);
    expect(chatHits).toBe(chatsBefore);
    const row = await chatRow(chat.id);
    expect(row.sealedTitle).not.toBeNull();
    expect(Buffer.from(row.sealedTitle!).includes(Buffer.from(PROMPT))).toBe(false);

    // Captured chat-attributed under the turn's flags: the workspace owner still cannot
    // read a member's personal-chat request through telemetry reads.
    const requests = await telemetryOf(workspace);
    const captured = requests.find((entry) => entry.chatId === chat.id);
    expect(captured).toBeDefined();
    expect(captured!.paramsBlobId).not.toBeNull();
    const listed = await setup.team.owner.caller.telemetry.listRequests({ workspace });
    expect(listed.page.map((entry) => entry.id)).not.toContain(captured!.id);
    await expect(
      setup.team.owner.caller.telemetry.getRequest({ workspace, request: captured!.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a null extraction value uses the answer's guess", async () => {
    const setup = await setupWorkspace("guess");
    const chat = await createKeyedChat(setup.team, setup.team.member, "personal");
    const chatsBefore = chatHits;
    await setup.team.member.caller.chats.regenerateTitle({ chatId: chat.id, prompt: PROMPT });
    expect(chatHits).toBe(chatsBefore);
    expect((await chatRow(chat.id)).sealedTitle).not.toBeNull();
  });

  test("extraction failure and empty fields fall back to the LLM title path", async () => {
    for (const mode of ["error", "nulls"] as const) {
      const setup = await setupWorkspace(mode);
      const chat = await createKeyedChat(setup.team, setup.team.member, "personal");
      const chatsBefore = chatHits;
      await setup.team.member.caller.chats.regenerateTitle({ chatId: chat.id, prompt: PROMPT });
      expect(chatHits).toBe(chatsBefore + 1);
      expect((await chatRow(chat.id)).sealedTitle).not.toBeNull();
    }
  });

  test("with the Chatroom recording switch off, title capture stores fingerprints only", async () => {
    const setup = await setupWorkspace("ok", false);
    const { member, workspace } = setup.team;
    const chat = await createKeyedChat(setup.team, member, "workspace");
    await member.caller.chats.regenerateTitle({ chatId: chat.id, prompt: PROMPT });

    const captured = (await telemetryOf(workspace)).find((entry) => entry.chatId === chat.id);
    expect(captured).toBeDefined();
    const [blob] = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.id, captured!.paramsBlobId!));
    expect(blob?.sealedEnvelope).toBeNull();
    // No plaintext prompt in any stored blob or the sealed title.
    const allBlobs = await db
      .select()
      .from(telemetryBlobs)
      .where(eq(telemetryBlobs.workspaceId, workspace));
    for (const entry of allBlobs) {
      for (const bytes of [entry.sealedEnvelope, entry.hash]) {
        if (bytes) expect(Buffer.from(bytes).includes(Buffer.from(PROMPT))).toBe(false);
      }
    }
  });
});

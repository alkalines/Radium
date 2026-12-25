import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ImportModel } from "contracts/gateway/models";
import { notificationAad } from "contracts/notifications/contract";
import type { Server } from "bun";
import { fromBase64Url, openBox, toBase64Url } from "radium-crypto";

import { createApp } from "../http/app";
import { getTestServices } from "../test/auth";
import { Experimental_ExtractionMockModelV4 } from "ai/test";

import { generateChatTitleByExtraction, titleFromText } from "chatroom/chats/titles";
import { type ChatTestUser, createKeyedChat, keyedTeam } from "../test/chats";

/*
 * Chat turns end to end (`POST /api/chat`, `GET /api/chat/:id/stream`, `chats.stop`) against a
 * local OpenAI-compatible upstream whose reply the test releases explicitly, so a generation can
 * be observed while it runs.
 */

/** Upstream replies held open per API key until the test resolves them. */
const gates = new Map<string, PromiseWithResolvers<void>>();
const inlineReplies = new Set<string>();
/** Whole replies by upstream model id; other models answer the gated greeting. */
const replies = new Map<string, string>();
let upstream: Server<undefined>;
let app: ReturnType<typeof createApp>;

function chunk(delta: object, finish: string | null, usage?: object) {
  return `data: ${JSON.stringify({
    id: "upstream-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "upstream-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const gate = gates.get(key);
      const { model: asked, stream } = (await request.json()) as {
        model: string;
        stream?: boolean;
      };
      const reply = replies.get(asked);
      if (reply !== undefined && !stream) {
        return Response.json({
          id: "upstream-1",
          object: "chat.completion",
          created: 1,
          model: asked,
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        });
      }
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            const inline = inlineReplies.delete(key);
            controller.enqueue(
              encoder.encode(
                chunk(
                  {
                    role: "assistant",
                    content:
                      reply ?? (inline ? 'Before\n```openui-lang\nroot = Col([Text("Re' : "Hello "),
                  },
                  null,
                ),
              ),
            );
            await gate?.promise;
            if (reply === undefined) {
              controller.enqueue(
                encoder.encode(chunk({ content: inline ? 'ady")])\n```\nAfter' : "world" }, null)),
              );
            }
            controller.enqueue(
              encoder.encode(
                chunk({}, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }),
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  app = createApp(getTestServices);
});

afterAll(() => {
  for (const gate of gates.values()) gate.resolve();
  upstream.stop(true);
});

function model(slug: string): ImportModel {
  return {
    global: {
      name: slug,
      slug,
      launch_date: Date.UTC(2026, 0, 1),
      type: "chat",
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
      supported_parameters: [],
      moderated: false,
    },
  };
}

/** A keyed team whose workspace routes a fresh model to the fake upstream through one key. */
async function routedTeam(inline = false) {
  const setup = await keyedTeam();
  const slug = `m-${crypto.randomUUID()}`;
  await setup.owner.caller.gateway.providers.import({
    workspace: setup.workspace,
    provider: {
      slug: "p",
      name: "Fake",
      npm: "@ai-sdk/openai-compatible",
      env: ["API_KEY"],
      api: `http://127.0.0.1:${upstream.port}/v1`,
    },
    models: [model(slug)],
  });
  const key = `sk-${crypto.randomUUID()}`;
  const gate = Promise.withResolvers<void>();
  gates.set(key, gate);
  if (inline) inlineReplies.add(key);
  await setup.owner.caller.gateway.credentials.create({
    workspace: setup.workspace,
    provider: "p",
    values: { API_KEY: key },
  });
  return { ...setup, slug, gate };
}

function send(user: ChatTestUser, chat: Awaited<ReturnType<typeof createKeyedChat>>, slug: string) {
  const body = JSON.stringify({
    id: chat.id,
    model: slug,
    messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Say hello" }] }],
    recipientKey: {
      e2eeId: chat.keys.e2eeId,
      epoch: chat.keys.epoch,
      publicKey: toBase64Url(chat.keys.publicKeys.get(chat.keys.epoch)!),
    },
  });
  const headers = new Headers(user.headers);
  headers.set("content-type", "application/json");
  headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
  return app.fetch(new Request("http://localhost/api/chat", { method: "POST", headers, body }));
}

function resume(user: ChatTestUser, chatId: string) {
  return app.fetch(
    new Request(`http://localhost/api/chat/${chatId}/stream`, { headers: user.headers }),
  );
}

/** An SSE body reader that accumulates text across reads. */
function sse(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let read = "";
  return {
    /** Reads until the text so far contains `text`, or the body ends; returns the text so far. */
    async until(text: string) {
      while (!read.includes(text)) {
        const next = await reader.read();
        if (next.done) break;
        read += next.value;
      }
      return read;
    },
    async all() {
      for (;;) {
        const next = await reader.read();
        if (next.done) return read;
        read += next.value;
      }
    },
    cancel: () => reader.cancel(),
  };
}

/**
 * Waits for the chat's reply to be saved: a resumed stream ends only after its reply was persisted
 * (and `204` means it already was).
 */
async function settled(user: ChatTestUser, chatId: string) {
  const attached = await resume(user, chatId);
  if (attached.status === 200) await sse(attached).all();
  return user.caller.chats.get({ chatId });
}

describe("chat streams", () => {
  test("a Rich UI chat streams inline programs through Gateway without a rendering call", async () => {
    const setup = await routedTeam(true);
    const { owner, slug, gate } = setup;
    // The chat's own format wins over a Markdown-only workspace default.
    await owner.caller.workspaces.updateSettings({
      workspace: setup.workspace,
      responseFormat: "markdown",
    });
    const chat = await createKeyedChat(setup, owner, "workspace");
    await owner.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: "openui" });
    const stream = sse(await send(owner, chat, slug));
    try {
      const first = await stream.until("openui-lang");
      expect(first).toContain("openui-lang");
      expect(first).toContain('"openUi":true');
      expect(first).toContain('"openUiVersion":3');
      expect(first).not.toContain("openUiHtmlView");
      expect(first).not.toContain("After");
    } finally {
      gate.resolve();
    }
    const body = await stream.all();
    expect(body).toContain("After");
    expect(body).not.toContain("render_ui");
    expect((await owner.caller.chats.messages({ chatId: chat.id })).entries).toHaveLength(2);
  });

  test("a program that does not render is repaired by the workspace's model before the reply ends", async () => {
    const setup = await routedTeam();
    const { owner, slug, gate, workspace } = setup;
    gate.resolve();
    const repairSlug = `r-${crypto.randomUUID()}`;
    await owner.caller.gateway.providers.addModels({
      workspace,
      slug: "p",
      models: [model(repairSlug)],
    });
    await owner.caller.gateway.models.setOpenUiRepairModel({ workspace, model: repairSlug });
    // The currency and its decimals are swapped: safe to run, but the library cannot draw it.
    replies.set(
      slug,
      'Before\n```openui-lang\nroot = Col([Text(@Format(5,"currency","EUR",0))])\n```\nAfter',
    );
    const fixed = 'root = Col([Text(@Format(5,"currency",0,"EUR"))])';
    replies.set(repairSlug, `\`\`\`openui-lang\n${fixed}\n\`\`\``);
    const chat = await createKeyedChat(setup, owner, "workspace");
    const body = await sse(await send(owner, chat, slug)).all();
    expect(body).toContain("After");
    const repairs = /"openUiRepairs":(\[\{.*?\}\])/.exec(body)?.[1];
    expect(JSON.parse(repairs!)).toEqual([
      { source: 'root = Col([Text(@Format(5,"currency","EUR",0))])\n', code: fixed },
    ]);
    expect((await owner.caller.chats.messages({ chatId: chat.id })).entries).toHaveLength(2);
  });

  test("a Markdown-only chat's reply carries no Rich UI metadata", async () => {
    const setup = await routedTeam();
    const { owner, slug, gate } = setup;
    const chat = await createKeyedChat(setup, owner, "workspace");
    await owner.caller.chats.setResponseFormat({ chatId: chat.id, responseFormat: "markdown" });
    const stream = sse(await send(owner, chat, slug));
    gate.resolve();
    const body = await stream.all();
    expect(body).toContain("world");
    expect(body).not.toContain('"openUi"');
    expect(body).not.toContain("openUiVersion");
  });

  test("a second Tab attaches to the running reply; after it ends, resume answers 204", async () => {
    const setup = await routedTeam();
    const { member, other, stranger } = setup;
    const chat = await createKeyedChat(setup, member, "workspace");

    const response = await send(member, chat, setup.slug);
    expect(response.status).toBe(200);
    const first = sse(response);
    expect(await first.until("Hello")).toContain("Hello");

    // One generation per chat.
    expect((await send(member, chat, setup.slug)).status).toBe(409);
    expect((await member.caller.chats.get({ chatId: chat.id })).activeStream).toBe(true);
    expect((await member.caller.chats.messages({ chatId: chat.id })).entries).toHaveLength(1);

    const attached = await resume(other, chat.id);
    expect(attached.status).toBe(200);
    expect((await resume(stranger, chat.id)).status).toBe(404);

    setup.gate.resolve();
    const replay = await sse(attached).all();
    expect(replay).toContain("Hello");
    expect(replay).toContain("world");
    expect(await first.all()).toContain("world");

    const saved = await other.caller.chats.messages({ chatId: chat.id });
    expect(saved.activeStream).toBe(false);
    expect(saved.entries.map((entry) => entry.position)).toEqual([0, 1]);
    expect(saved.capsules.length).toBeGreaterThanOrEqual(2);
    expect((await resume(other, chat.id)).status).toBe(204);
  });

  test("the reply survives the sender leaving; stop saves it interrupted", async () => {
    const setup = await routedTeam();
    const { member } = setup;
    const left = await createKeyedChat(setup, member, "personal");

    const response = await send(member, left, setup.slug);
    const sender = sse(response);
    await sender.until("Hello");
    await sender.cancel();
    setup.gate.resolve();
    const done = await settled(member, left.id);
    expect(done.interruption).toBeNull();
    expect((await member.caller.chats.messages({ chatId: left.id })).entries).toHaveLength(2);

    // The user who sent the turn is told, with the content sealed to their identity.
    const notices = await member.caller.notifications.recent();
    expect(notices).toMatchObject([
      {
        kind: "session_finished",
        chat: left.id,
        workspace: setup.workspace,
        path: `/chat/${left.id}`,
      },
    ]);
    const opened = await openBox({
      seed: member.identity.encryption.seed,
      box: fromBase64Url(notices[0]!.sealed!.box),
      aad: notificationAad(member.id, setup.workspace, notices[0]!.id),
      pad: "short",
    });
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual({
      title: "Session finished",
      body: "Session",
    });
    expect(await setup.owner.caller.notifications.recent()).toEqual([]);
  });

  test("stop interrupts the running generation", async () => {
    const setup = await routedTeam();
    const { member } = setup;
    const chat = await createKeyedChat(setup, member, "personal");

    const response = await send(member, chat, setup.slug);
    const sender = sse(response);
    await sender.until("Hello");
    await member.caller.chats.stop({ chatId: chat.id });
    await sender.all();
    const done = await settled(member, chat.id);
    expect(done.interruption).toBe("interrupted");
    // A stopped turn notifies nobody.
    expect(await member.caller.notifications.recent()).toEqual([]);
    setup.gate.resolve();
  });

  test("a turn to a key other than the current one is refused", async () => {
    const setup = await routedTeam();
    const { member } = setup;
    const chat = await createKeyedChat(setup, member, "personal");
    chat.keys.epoch = 1;
    expect((await send(member, chat, setup.slug)).status).toBe(409);
    setup.gate.resolve();
  });
});

describe("titles", () => {
  test("model answers are read as JSON, fenced JSON or text", () => {
    expect(titleFromText('{"emoji":"🚀","title":"Launch plan"}')).toEqual({
      emoji: "🚀",
      title: "Launch plan",
    });
    expect(titleFromText('```json\n{"emoji":"📦","title":"Ship it"}\n```')).toEqual({
      emoji: "📦",
      title: "Ship it",
    });
    expect(titleFromText("🎉 Party time")).toEqual({ emoji: "🎉", title: "Party time" });
    expect(titleFromText("Hello world")).toEqual({ emoji: "💬", title: "Hello world" });
  });

  test("extraction titles sanitize extracted values and use guesses for nulls", async () => {
    const values = new Experimental_ExtractionMockModelV4({
      doExtract: async ({ state }) => {
        expect(state).toEqual([{ type: "text", text: "fix the blank checkout page" }]);
        return {
          answers: {
            title: { type: "text", value: "Blank Checkout Page" },
            emoji: { type: "text", value: "🛒" },
          },
          warnings: [],
        };
      },
    });
    expect(await generateChatTitleByExtraction(values, "fix the blank checkout page")).toEqual({
      emoji: "🛒",
      title: "Blank Checkout Page",
    });

    const guesses = new Experimental_ExtractionMockModelV4({
      doExtract: async () => ({
        answers: {
          title: { type: "text", value: null, guess: "Guessed Title" },
          emoji: { type: "text", value: null, guess: "🧾" },
        },
        warnings: [],
      }),
    });
    expect(await generateChatTitleByExtraction(guesses, "anything")).toEqual({
      emoji: "🧾",
      title: "Guessed Title",
    });
  });

  test("empty extraction titles and refusals fail so callers fall back to the LLM path", async () => {
    const empty = new Experimental_ExtractionMockModelV4({
      doExtract: async () => ({
        answers: {
          title: { type: "text", value: null },
          emoji: { type: "text", value: null },
        },
        warnings: [],
      }),
    });
    await expect(generateChatTitleByExtraction(empty, "anything")).rejects.toThrow(
      "Extraction returned no title.",
    );

    const refusing = new Experimental_ExtractionMockModelV4({
      doExtract: async () => ({
        answers: {
          title: { type: "refusal" },
          emoji: { type: "refusal" },
        },
        warnings: [],
      }),
    });
    await expect(generateChatTitleByExtraction(refusing, "anything")).rejects.toThrow();
  });
});

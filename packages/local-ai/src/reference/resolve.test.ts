import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { LocalAiError } from "../errors.js";
import type { LocalAiDeps, ResolvedReference, ResolvedVariant } from "../types.js";
import {
  parseReference,
  resolveReference,
  selectVariant,
  type ParsedReference,
} from "./resolve.js";

const TOKEN = "hf_secret_token_for_test";
const OID_A = "a".repeat(64);
const OID_B = "b".repeat(64);

interface RecordedCall {
  url: string;
  authorization: string | null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fetch stub that records each URL and Authorization header, then delegates to the handler. */
function stubFetch(
  handler: (url: string, authorization: string | null) => Response,
  calls: RecordedCall[],
): typeof fetch {
  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ url: String(input), authorization });
    return handler(String(input), authorization);
  };
  return stub as typeof fetch;
}

function ggufModelInfo(): Record<string, unknown> {
  return {
    sha: "abc123resolvedsha",
    gated: false,
    private: false,
    siblings: [
      {
        rfilename: "model-Q4_K_M.gguf",
        size: 4_000_000_000,
        lfs: { oid: OID_A, size: 4_000_000_000 },
      },
      { rfilename: "model-Q8_0.gguf", size: 7_000_000_000, oid: OID_B },
      { rfilename: "README.md", size: 1234 },
      { rfilename: "config.json", size: 900 },
    ],
  };
}

function ggufConfig(): Record<string, unknown> {
  return {
    max_position_embeddings: 32768,
    architectures: ["LlamaForCausalLM"],
    model_type: "llama",
    num_hidden_layers: 32,
    num_key_value_heads: 8,
    num_attention_heads: 32,
    hidden_size: 4096,
  };
}

function fakeResolution(overrides: Partial<ResolvedReference>): ResolvedReference {
  return {
    reference: "hf.co/owner/repo",
    source: "huggingface",
    repo: "owner/repo",
    gated: "public",
    variants: [],
    ...overrides,
  };
}

describe("parseReference", () => {
  const cases: Array<{ input: string; expected: ParsedReference }> = [
    { input: "hf.co/owner/repo", expected: { source: "huggingface", repo: "owner/repo" } },
    {
      input: "https://huggingface.co/owner/repo",
      expected: { source: "huggingface", repo: "owner/repo" },
    },
    {
      input: "https://huggingface.co/owner/repo/tree/main/sub/model.gguf",
      expected: {
        source: "huggingface",
        repo: "owner/repo",
        revision: "main",
        file: "sub/model.gguf",
      },
    },
    {
      input: "https://huggingface.co/owner/repo/resolve/v1.0/model.gguf",
      expected: { source: "huggingface", repo: "owner/repo", revision: "v1.0", file: "model.gguf" },
    },
    {
      input: "https://huggingface.co/owner/repo/blob/main/README.md",
      expected: { source: "huggingface", repo: "owner/repo", revision: "main", file: "README.md" },
    },
    {
      input: "hf.co/owner/repo/resolve/main/model-Q4_K_M.gguf",
      expected: {
        source: "huggingface",
        repo: "owner/repo",
        revision: "main",
        file: "model-Q4_K_M.gguf",
      },
    },
    {
      input: "hf.co/owner/repo@main",
      expected: { source: "huggingface", repo: "owner/repo", revision: "main" },
    },
    // Docker Model Runner names hub pulls with a Docker tag on the host form; the tag is not
    // part of the hub repository id, while bare engine-tag forms below keep theirs.
    {
      input: "huggingface.co/owner/repo:latest",
      expected: { source: "huggingface", repo: "owner/repo" },
    },
    {
      input: "hf.co/owner/repo:latest",
      expected: { source: "huggingface", repo: "owner/repo" },
    },
    {
      input: "https://huggingface.co/owner/repo:latest",
      expected: { source: "huggingface", repo: "owner/repo" },
    },
    // Bare owner/repo is the documented Hugging Face shorthand.
    { input: "owner/repo", expected: { source: "huggingface", repo: "owner/repo" } },
    {
      input: "owner/repo/model.gguf",
      expected: { source: "huggingface", repo: "owner/repo", file: "model.gguf" },
    },
    {
      input: "qwen2.5-coder:Q4_K_M",
      expected: { source: "engine-tag", repo: "qwen2.5-coder", tag: "Q4_K_M" },
    },
    {
      input: "ai/qwen2.5:Q4_K_M",
      expected: { source: "engine-tag", repo: "ai/qwen2.5", tag: "Q4_K_M" },
    },
    { input: "/models/local.gguf", expected: { source: "custom", file: "/models/local.gguf" } },
    { input: "./models/local.gguf", expected: { source: "custom", file: "./models/local.gguf" } },
    { input: "~/models/local.gguf", expected: { source: "custom", file: "~/models/local.gguf" } },
    {
      input: "https://example.com/models/model.gguf",
      expected: { source: "url", file: "model.gguf" },
    },
    {
      input: "https://example.com/a/b/model-Q4_K_M.gguf",
      expected: { source: "url", file: "model-Q4_K_M.gguf" },
    },
  ];

  test.each(cases)("$input", ({ input, expected }) => {
    expect(parseReference(input)).toEqual(expected);
  });
});

describe("resolveReference (Hugging Face)", () => {
  test("lists GGUF variants with sizes and digests, plus config evidence, without weights", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      if (url.includes("/config.json")) {
        return jsonResponse(ggufConfig());
      }
      return jsonResponse({}, 404);
    }, calls);
    const deps: LocalAiDeps = { fetch: fetchFn };

    const resolution = await resolveReference("hf.co/owner/model", deps);

    expect(resolution.source).toBe("huggingface");
    expect(resolution.repo).toBe("owner/model");
    expect(resolution.revision).toBe("abc123resolvedsha");
    expect(resolution.gated).toBe("public");
    expect(resolution.format).toBe("gguf");
    expect(resolution.architecture).toBe("LlamaForCausalLM");
    expect(resolution.trainedMaxContext).toBe(32768);
    expect(resolution.kv).toEqual({ layers: 32, kvHeads: 8, headDim: 128 });
    expect(resolution.variants).toEqual([
      { id: "model-Q4_K_M.gguf", format: "gguf", sizeBytes: 4_000_000_000, digest: OID_A },
      { id: "model-Q8_0.gguf", format: "gguf", sizeBytes: 7_000_000_000, digest: OID_B },
    ]);
    expect(calls.some((call) => call.url.includes("?blobs=true"))).toBe(true);
  });

  test("a looped architecture's KV evidence counts layers per loop", async () => {
    const loopedConfig = {
      max_position_embeddings: 524288,
      architectures: ["NanbeigeForCausalLM"],
      model_type: "nanbeige",
      num_hidden_layers: 22,
      num_key_value_heads: 8,
      num_attention_heads: 48,
      head_dim: 128,
      hidden_size: 3072,
      num_loops: 2,
      loop_loss_weights: [],
    };
    const fetchLooped = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      return jsonResponse(loopedConfig);
    }, []);
    const looped = await resolveReference("hf.co/owner/model", { fetch: fetchLooped });
    // Two loops over 22 physical layers, each with its own KV cache.
    expect(looped.kv).toEqual({ layers: 44, kvHeads: 8, headDim: 128 });

    // Non-empty per-loop loss weights declare the loop count the same way model code derives
    // it (weights length + 1), taking precedence over any num_loops value.
    const fetchWeighted = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      return jsonResponse({ ...loopedConfig, num_loops: 9, loop_loss_weights: [0.5, 1] });
    }, []);
    const weighted = await resolveReference("hf.co/owner/model", { fetch: fetchWeighted });
    expect(weighted.kv).toEqual({ layers: 66, kvHeads: 8, headDim: 128 });
  });

  test("a hybrid config nested under text_config sizes KV at its full-attention layers only", async () => {
    // Qwen3.5-family shape: decoder settings live under text_config, and only every fourth
    // layer is full attention (the rest hold fixed-size recurrent state, not a KV cache).
    const layerTypes = Array.from({ length: 32 }, (_, index) =>
      (index + 1) % 4 === 0 ? "full_attention" : "linear_attention",
    );
    const hybridConfig = {
      architectures: ["Qwen3_5ForConditionalGeneration"],
      model_type: "qwen3_5",
      text_config: {
        model_type: "qwen3_5_text",
        max_position_embeddings: 262144,
        num_hidden_layers: 32,
        num_attention_heads: 16,
        num_key_value_heads: 4,
        head_dim: 256,
        hidden_size: 4096,
        full_attention_interval: 4,
        layer_types: layerTypes,
      },
    };
    const fetchHybrid = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      return jsonResponse(hybridConfig);
    }, []);
    const resolution = await resolveReference("hf.co/owner/model", { fetch: fetchHybrid });
    expect(resolution.trainedMaxContext).toBe(262144);
    // 8 of 32 layers carry KV — not all 32 physical layers.
    expect(resolution.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
    expect(resolution.architecture).toBe("Qwen3_5ForConditionalGeneration");

    // Without an explicit layout, the interval alone declares the same full-attention subset.
    const intervalFetch = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      return jsonResponse({
        ...hybridConfig,
        text_config: { ...hybridConfig.text_config, layer_types: undefined },
      });
    }, []);
    const byInterval = await resolveReference("hf.co/owner/model", { fetch: intervalFetch });
    expect(byInterval.kv).toEqual({ layers: 8, kvHeads: 4, headDim: 256 });
  });

  test("a specified file filters variants to that file, and a missing file to none", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse(ggufModelInfo());
      }
      return jsonResponse(ggufConfig());
    }, calls);
    const deps: LocalAiDeps = { fetch: fetchFn };

    const named = await resolveReference("hf.co/owner/model/resolve/main/model-Q4_K_M.gguf", deps);
    expect(named.file).toBe("model-Q4_K_M.gguf");
    expect(named.variants.map((variant) => variant.id)).toEqual(["model-Q4_K_M.gguf"]);

    const missing = await resolveReference("hf.co/owner/model/resolve/main/nope.gguf", deps);
    expect(missing.variants).toEqual([]);
  });

  test("config quantization evidence wins over the repo name for a safetensors set", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse({
          sha: "awqsha",
          gated: false,
          private: false,
          siblings: [
            { rfilename: "model-00001-of-00002.safetensors", size: 2_000_000_000 },
            { rfilename: "model-00002-of-00002.safetensors", size: 3_000_000_000 },
            { rfilename: "model.safetensors.index.json", size: 1000 },
            { rfilename: "config.json", size: 500 },
          ],
        });
      }
      return jsonResponse({
        quantization_config: { quant_method: "awq" },
        max_sequence_length: 8192,
        architectures: ["Qwen2ForCausalLM"],
        model_type: "qwen2",
      });
    }, calls);

    // The repo name says gptq; the config says awq, and the config wins.
    const resolution = await resolveReference("hf.co/owner/model-gptq", { fetch: fetchFn });

    expect(resolution.variants).toEqual([
      { id: "model-gptq", format: "safetensors-awq", sizeBytes: 5_000_001_000 },
    ]);
    expect(resolution.format).toBe("safetensors-awq");
    expect(resolution.trainedMaxContext).toBe(8192);
    expect(resolution.architecture).toBe("Qwen2ForCausalLM");
    expect(resolution.kv).toBeUndefined();
  });

  test("a safetensors variant carries the fileset digest its local copy would hash to", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse({
          sha: "filesetsha",
          gated: false,
          private: false,
          siblings: [
            { rfilename: "model.safetensors", size: 10, oid: OID_A },
            { rfilename: "config.json", size: 2, oid: OID_B },
            { rfilename: "tokenizer.json", size: 3, oid: "c".repeat(64) },
            { rfilename: "README.md", size: 99, oid: "d".repeat(64) },
          ],
        });
      }
      return jsonResponse({ max_position_embeddings: 4096, architectures: ["Qwen2ForCausalLM"] });
    }, calls);

    const resolution = await resolveReference("hf.co/owner/repo", { fetch: fetchFn });
    const expected = createHash("sha256")
      .update(`config.json:${OID_B}:2\n`)
      .update(`model.safetensors:${OID_A}:10\n`)
      .update(`tokenizer.json:${"c".repeat(64)}:3\n`)
      .digest("hex");
    // README.md is outside the counted extensions, so it cannot perturb the digest.
    expect(resolution.variants).toEqual([
      { id: "repo", format: "safetensors", sizeBytes: 10, digest: expected },
    ]);
  });

  test("a safetensors set with incomplete file evidence carries no digest", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url) => {
      if (url.includes("/api/models/")) {
        return jsonResponse({
          sha: "partialsha",
          gated: false,
          private: false,
          siblings: [
            { rfilename: "model.safetensors", size: 10, oid: OID_A },
            // config.json without an oid: the counted set is incomplete, so no digest.
            { rfilename: "config.json", size: 2 },
          ],
        });
      }
      return jsonResponse({ max_position_embeddings: 4096, architectures: ["Qwen2ForCausalLM"] });
    }, calls);

    const resolution = await resolveReference("hf.co/owner/repo", { fetch: fetchFn });
    expect(resolution.variants).toEqual([{ id: "repo", format: "safetensors", sizeBytes: 10 }]);
  });

  test("401 without a machine-local token resolves gated/private with no variants", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url, authorization) => {
      if (url.includes("/api/models/")) {
        return authorization === null
          ? jsonResponse({ error: "unauthorized" }, 401)
          : jsonResponse(ggufModelInfo());
      }
      return jsonResponse(ggufConfig());
    }, calls);

    const resolution = await resolveReference("hf.co/owner/model", { fetch: fetchFn });

    expect(resolution.gated).toBe("private");
    expect(resolution.authRequired).toBe("HF_TOKEN");
    expect(resolution.variants).toEqual([]);
    expect(resolution.revision).toBe("main");
    expect(calls).toHaveLength(1);
  });

  test("401 with HF_TOKEN in deps.env retries once with the bearer header and resolves", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch((url, authorization) => {
      if (url.includes("/api/models/")) {
        if (authorization !== `Bearer ${TOKEN}`) {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        return jsonResponse({
          sha: "gatedsha",
          gated: "auto",
          private: false,
          siblings: [{ rfilename: "model-Q4_K_M.gguf", size: 10 }],
        });
      }
      return jsonResponse(ggufConfig());
    }, calls);
    const deps: LocalAiDeps = { fetch: fetchFn, env: { HF_TOKEN: TOKEN } };

    const resolution = await resolveReference("hf.co/owner/gated-model", deps);

    expect(resolution.gated).toBe("gated");
    expect(resolution.authRequired).toBe("HF_TOKEN");
    expect(resolution.variants).toEqual([
      { id: "model-Q4_K_M.gguf", format: "gguf", sizeBytes: 10 },
    ]);
    expect(calls.some((call) => call.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(JSON.stringify(resolution)).not.toContain(TOKEN);
  });

  test("404 resolves to no variants with gated unknown instead of throwing", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch(() => jsonResponse({ error: "not found" }, 404), calls);

    const resolution = await resolveReference("hf.co/owner/missing", { fetch: fetchFn });

    expect(resolution.gated).toBe("unknown");
    expect(resolution.variants).toEqual([]);
    expect(resolution.revision).toBe("main");
  });

  test("a transport failure throws the fixed download-failed code", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch(() => {
      throw new TypeError("socket gone");
    }, calls);

    let code: string | undefined;
    try {
      await resolveReference("hf.co/owner/model", { fetch: fetchFn });
    } catch (error) {
      code = error instanceof LocalAiError ? error.code : "unexpected";
    }
    expect(code).toBe("LOCAL_AI_DOWNLOAD_FAILED");
  });
});

describe("resolveReference (engine-tag, url, custom)", () => {
  test("never touches the network and guesses format from the file extension", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = stubFetch(() => jsonResponse({}, 500), calls);
    const deps: LocalAiDeps = { fetch: fetchFn };

    const tag = await resolveReference("qwen2.5-coder:Q4_K_M", deps);
    expect(tag.source).toBe("engine-tag");
    expect(tag.repo).toBe("qwen2.5-coder");
    expect(tag.gated).toBe("unknown");
    expect(tag.variants).toEqual([{ id: "Q4_K_M" }]);

    const url = await resolveReference("https://example.com/models/model.gguf", deps);
    expect(url.source).toBe("url");
    expect(url.file).toBe("model.gguf");
    expect(url.variants).toEqual([{ id: "model.gguf", format: "gguf" }]);

    const custom = await resolveReference("/home/owner/models/model.gguf", deps);
    expect(custom.source).toBe("custom");
    expect(custom.variants).toEqual([{ id: "model.gguf", format: "gguf" }]);

    expect(calls).toHaveLength(0);
  });
});

describe("selectVariant", () => {
  const q4: ResolvedVariant = { id: "model-Q4_K_M.gguf", format: "gguf", sizeBytes: 4 };
  const q8: ResolvedVariant = { id: "model-Q8_0.gguf", format: "gguf", sizeBytes: 7 };

  test("exact id match wins, and a missing id refuses without substitution", () => {
    const resolution = fakeResolution({ variants: [q4, q8] });
    expect(selectVariant(resolution, "model-Q8_0.gguf")).toBe(q8);
    expect(selectVariant(resolution, "model-Q5_K_M.gguf")).toBeNull();
    expect(selectVariant(fakeResolution({ variants: [q4] }), "model-Q8_0.gguf")).toBeNull();
  });

  test("without an id, a reference file match wins over listing order", () => {
    const resolution = fakeResolution({
      file: "subdir/model-Q4_K_M.gguf",
      variants: [q8, { id: "subdir/model-Q4_K_M.gguf", format: "gguf" }],
    });
    expect(selectVariant(resolution)?.id).toBe("subdir/model-Q4_K_M.gguf");

    const byBasename = fakeResolution({
      file: "model-Q4_K_M.gguf",
      variants: [q8, { id: "models/model-Q4_K_M.gguf", format: "gguf" }],
    });
    expect(selectVariant(byBasename)?.id).toBe("models/model-Q4_K_M.gguf");
  });

  test("without an id or file, a sole variant is chosen and ambiguity is not guessed", () => {
    expect(selectVariant(fakeResolution({ variants: [q4] }))).toBe(q4);
    expect(selectVariant(fakeResolution({ variants: [q4, q8] }))).toBeNull();
    expect(selectVariant(fakeResolution({ variants: [] }))).toBeNull();
  });
});

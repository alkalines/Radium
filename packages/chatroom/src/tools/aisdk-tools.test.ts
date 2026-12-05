import { expect, test } from "bun:test";
import {
  exaApiKeySchema,
  mcpServerCreateSchema,
  toolNamePrefix,
  uniqueToolName,
} from "contracts/chatroom/tools";

test("MCP configuration normalizes HTTP URLs and names without accepting other protocols", () => {
  const parse = (url: string, name = "Search") =>
    mcpServerCreateSchema.safeParse({ name, url, auth: "none" });

  expect(parse(" https://example.invalid/mcp ")).toMatchObject({
    success: true,
    data: { url: "https://example.invalid/mcp", name: "Search", codeMode: true },
  });
  expect(parse("http://localhost:3000/mcp")).toMatchObject({
    success: true,
    data: { url: "http://localhost:3000/mcp" },
  });
  expect(parse("relative/path").success).toBe(false);
  expect(parse("file:///etc/passwd").success).toBe(false);
  expect(parse("https://a.test", "  Search  ")).toMatchObject({ data: { name: "Search" } });
  expect(parse("https://a.test", "  ").success).toBe(false);
});

test("Exa keys trim input and tool names avoid built-in and MCP collisions", () => {
  expect(exaApiKeySchema.parse("  test-key  ")).toBe("test-key");
  expect(exaApiKeySchema.safeParse(" \n ").success).toBe(false);
  expect(toolNamePrefix("Web Search!")).toBe("web_search");
  expect(toolNamePrefix("!!!")).toBe("mcp");
  expect(uniqueToolName({ web_search: true, web_search_2: true }, "web_search")).toBe(
    "web_search_3",
  );
});

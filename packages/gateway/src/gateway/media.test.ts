import { expect, test } from "bun:test";
import { CompletionRequestError } from "./pipeline";
import { mediaUrl, providerApiUrl } from "./media";

test("mediaUrl refuses loopback, private, link-local and metadata addresses", () => {
  const refused = [
    "http://127.0.0.1/secret",
    "http://2130706433/secret",
    "http://10.0.0.5/file.png",
    "http://172.16.0.5/file.png",
    "http://192.168.1.5/file.png",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/file.png",
    "http://[::ffff:127.0.0.1]/file.png",
    "http://[fe80::1]/file.png",
    "http://[fd00:ec2::254]/latest",
    "http://[fc00::1]/file.png",
    "https://localhost/file.png",
    "https://printer.local/file.png",
    "https://svc.internal/file.png",
    "https://user:pass@example.com/file.png",
    "ftp://example.com/file.png",
    "not a url",
  ];
  for (const url of refused) {
    expect(() => mediaUrl(url)).toThrow(CompletionRequestError);
  }
  expect(mediaUrl("https://cdn.example.com/a.png?signature=1").hostname).toBe("cdn.example.com");
  expect(mediaUrl("https://8.8.8.8/a.png").hostname).toBe("8.8.8.8");
});

test("providerApiUrl allows LAN endpoints only for custom adapters", () => {
  expect(providerApiUrl("http://192.168.1.5:11434/v1", "@ai-sdk/openai-compatible").hostname).toBe(
    "192.168.1.5",
  );
  expect(providerApiUrl("http://localhost:11434/v1", "radium-local-ai").hostname).toBe("localhost");
  expect(() => providerApiUrl("http://192.168.1.5/v1", "@ai-sdk/openai")).toThrow();
  expect(() => providerApiUrl("http://127.0.0.1/v1", "@ai-sdk/anthropic")).toThrow();
  expect(() => providerApiUrl("http://169.254.169.254/v1", "@ai-sdk/openai-compatible")).toThrow();
  expect(() => providerApiUrl("http://[fd00:ec2::254]/v1", "@ai-sdk/openai-compatible")).toThrow();
  expect(() => providerApiUrl("https://user:pass@api.openai.com/v1", "@ai-sdk/openai")).toThrow();
  expect(() => providerApiUrl("ftp://example.com/v1", "@ai-sdk/openai")).toThrow();
});

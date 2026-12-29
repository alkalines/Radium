import { expect, test } from "bun:test";
import { CompletionRequestError } from "./pipeline";
import { addressRisk, type HostRisk, mediaUrl, providerApiUrl } from "./media";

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

test("addressRisk classifies resolved IPv4 and IPv6 addresses", () => {
  const cases: Array<[string, HostRisk | undefined]> = [
    ["127.0.0.1", "loopback"],
    ["127.255.0.9", "loopback"],
    ["0.0.0.0", "loopback"],
    ["10.1.2.3", "private"],
    ["172.31.255.255", "private"],
    ["192.168.0.1", "private"],
    ["100.64.0.1", "private"],
    ["100.127.255.254", "private"],
    ["169.254.1.1", "link-local"],
    ["169.254.169.254", "metadata"],
    ["100.100.100.200", "metadata"],
    ["::1", "loopback"],
    ["::", "loopback"],
    ["fe80::1", "link-local"],
    ["FEBF::abcd", "link-local"],
    ["fd12:3456::1", "private"],
    ["fc00::1", "private"],
    ["fd00:ec2::254", "metadata"],
    ["::ffff:10.0.0.1", "private"],
    ["::ffff:7f00:1", "loopback"],
    ["::ffff:169.254.169.254", "metadata"],
    ["198.18.0.1", "private"],
    ["198.19.255.255", "private"],
    ["192.0.0.8", "private"],
    ["192.0.0.192", "metadata"],
    ["224.0.0.251", "private"],
    ["239.255.255.250", "private"],
    ["240.0.0.1", "private"],
    ["255.255.255.255", "private"],
    ["64:ff9b::a00:1", "private"],
    ["64:ff9b::169.254.169.254", "metadata"],
    ["2002:7f00:1::", "loopback"],
    ["2002:c0a8:101::1", "private"],
    ["ff02::1", "private"],
    ["ff05::1:3", "private"],
    ["fe80::1%eth0", "private"],
    ["example.com", "private"],
    ["8.8.8.8", undefined],
    ["100.128.0.1", undefined],
    ["172.32.0.1", undefined],
    ["2606:4700::1111", undefined],
    ["::ffff:8.8.8.8", undefined],
    ["198.20.0.1", undefined],
    ["192.0.1.1", undefined],
    ["223.255.255.255", undefined],
    ["64:ff9b::808:808", undefined],
    ["2002:808:808::1", undefined],
  ];
  for (const [address, risk] of cases) {
    expect([address, addressRisk(address)]).toEqual([address, risk]);
  }
});

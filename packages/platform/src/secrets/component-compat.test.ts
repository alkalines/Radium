/**
 * Cross-checks the port against the `convex-secret-store` 0.2.0 source itself, imported from the
 * Convex backend's node_modules (test only). Delete this file when `packages/backend` is removed at
 * cutover; `secrets.test.ts` keeps covering the format through its static fixture.
 */
import { describe, expect, test } from "bun:test";

import * as component from "../../../backend/node_modules/convex-secret-store/src/component/crypto";
import { parseKeyEntries as componentParseKeyEntries } from "../../../backend/node_modules/convex-secret-store/src/keys-format";
import { decryptSecret, encryptSecret, rewrapSecretDek } from "./envelope";
import { loadSecretKeyring, parseKeyEntries } from "./keys";

const KEY_1 = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const KEY_2 = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
const location = { namespace: "workspace:ws1:mcp:server1", name: "bearer" };
const values = ["", "plain token", 'ünïcode ✓ "quoted" \u0000 nul', "x".repeat(4096)];

describe("convex-secret-store 0.2.0 interoperability", () => {
  test("decrypts envelopes the component writes", async () => {
    const keyring = await loadSecretKeyring(`1:${KEY_1},2:${KEY_2}`);
    for (const keyVersion of [1, 2]) {
      const kek = await component.importKey(keyVersion === 1 ? KEY_1 : KEY_2);
      for (const value of values) {
        const written = await component.encryptSecret({ value, ...location, keyVersion, kek });
        const envelope = { ...written, wrappedDek: written.wrappedDEK, keyVersion };
        expect(await decryptSecret(keyring, location, envelope)).toBe(value);
      }
    }
  });

  test("writes envelopes the component decrypts, and re-wraps compatibly", async () => {
    const keyring = await loadSecretKeyring(`1:${KEY_1}`);
    const rotated = await loadSecretKeyring(`1:${KEY_1},2:${KEY_2}`);
    const kek2 = await component.importKey(KEY_2);

    for (const value of values) {
      const envelope = await encryptSecret(keyring, location, value);
      const read = (wrappedDEK: string, dekIv: string, keyVersion: number, kek: CryptoKey) =>
        component.decryptSecret({ ...envelope, wrappedDEK, dekIv, ...location, keyVersion, kek });
      expect(
        await read(envelope.wrappedDek, envelope.dekIv, 1, await component.importKey(KEY_1)),
      ).toBe(value);

      const rewrapped = await rewrapSecretDek(rotated, location, envelope);
      expect(rewrapped.keyVersion).toBe(2);
      expect(await read(rewrapped.wrappedDek, rewrapped.dekIv, 2, kek2)).toBe(value);
    }
  });

  test("uses the component's AAD encoding", async () => {
    const kek = await component.importKey(KEY_1);
    const written = await component.encryptSecret({ value: "v", ...location, keyVersion: 1, kek });
    const dek = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: component.base64UrlDecode(written.dekIv) as Uint8Array<ArrayBuffer>,
          additionalData: new TextEncoder().encode(
            JSON.stringify(["dek", location.namespace, location.name, 1]),
          ),
        },
        kek,
        component.base64UrlDecode(written.wrappedDEK) as Uint8Array<ArrayBuffer>,
      ),
    );
    expect(dek.byteLength).toBe(32);
    expect(
      new TextDecoder().decode(component.buildValueAAD(location.namespace, location.name)),
    ).toBe(JSON.stringify(["value", location.namespace, location.name]));
  });

  test("parses SECRET_STORE_KEYS like the component", () => {
    const accepted = [`1:${KEY_1}`, ` 2:${KEY_2} , 1:${KEY_1} `, `0:${KEY_1}`];
    const rejected = [
      "",
      " ",
      "1",
      `:${KEY_1}`,
      `-1:${KEY_1}`,
      `1.5:${KEY_1}`,
      `1:${KEY_1},`,
      `1:${KEY_1},1:${KEY_2}`,
      "1:c2hvcnQ=",
      `1:${KEY_1.slice(0, 43)}A`,
      `1:${KEY_1.replace("A", "-")}`,
    ];
    for (const raw of accepted) expect(parseKeyEntries(raw)).toEqual(componentParseKeyEntries(raw));
    for (const raw of rejected) {
      expect(() => componentParseKeyEntries(raw)).toThrow();
      expect(() => parseKeyEntries(raw)).toThrow();
    }
  });
});

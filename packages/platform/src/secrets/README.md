# secrets

The Secret Store: envelope encryption (AES-256-GCM data keys wrapped by versioned key-encryption keys), byte-compatible with the Convex secret-store component, with write-only/masked reads from every client's view and a never-rotating OPAQUE server setup.

## Start here

- **Entry service:** `store.ts` (`SecretStore`) — the API domains call.
- **Pieces:** `envelope.ts` (envelope format — preserved byte-for-byte), `keys.ts` (keyring loading), `namespaces.ts` (namespace constants), `rotation.ts`, `errors.ts`. There is no router; reads are masked by design.

## Allowed upstream imports

- **Allowed (tier 0, platform):** `db`, `ports`. Every other domain may import `secrets` for credential storage.

## Spec

- [Platform spec](../../../../openspec/specs/platform/spec.md) (Secret Store invariants).

## Tests

- **Primary:** `secrets.test.ts`; **also:** `component-compat.test.ts` (byte compatibility with the Convex component).

## Start here, not there

- Start in `store.ts` + `namespaces.ts`; do not start in `envelope.ts` unless the task changes the format — and then treat any format change as a compatibility break requiring a spec change.
- Never return plaintext secrets to clients; the masked/write-only contract is enforced here.

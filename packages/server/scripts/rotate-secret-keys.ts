/**
 * Re-wraps every Secret Store DEK under the newest `SECRET_STORE_KEYS` version.
 *
 *   1. Add the new key with a higher version: SECRET_STORE_KEYS="2:<new>,1:<old>" (restart servers).
 *   2. bun run secrets:rotate
 *   3. Remove the old key only after this prints "complete".
 *
 * Safe to re-run. Exits non-zero while rows remain off the active version.
 */
import { readEnv } from "platform/env";
import { createPorts } from "platform/ports";
import { loadSecretKeyring } from "platform/secrets/keys";
import { isRotationComplete, rotateSecretKeys } from "platform/secrets/rotation";

const env = readEnv();
const keyring = await loadSecretKeyring(env.SECRET_STORE_KEYS);
const ports = await createPorts(env);

try {
  const result = await rotateSecretKeys(ports.db, keyring);
  console.log(`Rotated ${result.rotated} secret(s) to key version ${result.activeVersion}.`);
  for (const secret of result.skipped) {
    console.warn(
      `Skipped "${secret.name}" in "${secret.namespace}" (key version ${secret.keyVersion}, ${secret.reason}): ` +
        "re-add the retired key or delete the secret.",
    );
  }

  const complete = await isRotationComplete(ports.db, keyring);
  console.log(
    complete
      ? "Rotation complete."
      : "Rotation incomplete: some secrets are not on the active version.",
  );
  process.exitCode = complete ? 0 : 1;
} finally {
  await ports.close();
}

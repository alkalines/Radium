// Docker versions report either the API endpoint or the underlying Unix dial error.
const endpointDenied =
  /^(?:error: )?permission denied while trying to connect to the docker (?:API|daemon socket) at unix:\/\/(\/(?:var\/)?run\/docker\.sock)(?::|$)/im;
const dialDenied =
  /^(?:error: )?(?:Get "http:\/\/%2F(?:var%2F)?run%2Fdocker\.sock\/[^"]+": )?dial unix (\/(?:var\/)?run\/docker\.sock): connect: permission denied$/im;

/** Select the command prefix, or stop if the probe failed for another reason. */
export function dockerPrefix(
  accessible: boolean,
  error: string,
  platform: string,
): string[] | null {
  if (accessible) return ["docker"];
  const socket = endpointDenied.exec(error)?.[1] ?? dialDenied.exec(error)?.[1];
  if (platform !== "linux" || !socket) return null;

  return [
    "sudo",
    "--preserve-env=POSTGRES_PORT,VALKEY_PORT,S3_PORT",
    "docker",
    "--host",
    `unix://${socket}`,
  ];
}

if (import.meta.main) {
  const probe = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "pipe" });
  const error = probe.stderr.toString();
  const prefix = dockerPrefix(probe.success, error, process.platform);
  if (!prefix) {
    process.stderr.write(error);
    process.exit(probe.exitCode);
  }

  if (!probe.success) console.error("Docker socket access denied. Using sudo for Docker.");
  const result = Bun.spawnSync([...prefix, ...Bun.argv.slice(2)], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  process.exit(result.exitCode);
}

import { expect, test } from "bun:test";
import { dockerPrefix } from "./docker";

test("accessible daemons use the caller's Docker context", () => {
  expect(dockerPrefix(true, "", "linux")).toEqual(["docker"]);
});

test("system socket denial selects sudo for that endpoint only", () => {
  for (const error of [
    "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock",
    "ERROR: permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get ...",
    'Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.47/info": dial unix /var/run/docker.sock: connect: permission denied',
  ]) {
    const prefix = dockerPrefix(false, error, "linux");
    expect(prefix?.[0]).toBe("sudo");
    expect(prefix).toContain("unix:///var/run/docker.sock");
    expect(dockerPrefix(false, error, "darwin")).toBeNull();
  }
});

test("other probe failures never escalate", () => {
  for (const error of [
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    "permission denied while trying to connect to the docker API at unix:///run/user/1000/docker.sock",
    "permission denied while trying to connect to the docker API at unix:///var/run/docker.sock.proxy",
    "ssh: Permission denied (publickey).",
    "remote error: dial unix /var/run/docker.sock: connect: permission denied",
    "open /home/user/.docker/config.json: permission denied",
  ]) {
    expect(dockerPrefix(false, error, "linux")).toBeNull();
  }
});

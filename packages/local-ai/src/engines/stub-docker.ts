import type { ProcessRunner } from "../types.js";

/*
 * Test-only stub Docker harness: a `ProcessRunner` that records every invocation's argv and
 * answers from scripted matcher/responder rules (first match whose responder returns a result
 * wins), falling back to tame defaults (`docker version` reports a client version, everything
 * else succeeds empty) so adapter tests need no Docker daemon. Deliberately NOT exported from
 * the package index — it exists only for this package's (and later suites') tests.
 */

/** One recorded stub invocation: binary, argv copy, and env copy when the caller passed any. */
export interface StubDockerCall {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

/** A scripted result; omitted fields take the empty-success defaults. */
export interface StubDockerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Decides whether a scripted response applies to a recorded call. */
export type StubDockerMatcher = (call: StubDockerCall) => boolean;

/** A static partial result, or a responder that may decline by returning `undefined`. */
export type StubDockerResponder =
  | Partial<StubDockerResult>
  | ((call: StubDockerCall) => Partial<StubDockerResult> | undefined);

/** The stub harness: recorded calls, the process runner to inject, and scripting controls. */
export interface StubDocker {
  calls: StubDockerCall[];
  process: ProcessRunner;
  which(name: string): string | null;
  on(matcher: StubDockerMatcher, responder: StubDockerResponder): void;
  /** Clear recorded calls and scripted rules (the creation-time responder is kept). */
  reset(): void;
  /** Flip whether `which("docker")` resolves, to exercise docker-unavailable paths. */
  setDockerAvailable(available: boolean): void;
}

/** Matcher factory: calls whose first argv token is `command` (e.g. `"ps"`, `"run"`). */
export function stubDockerCommand(command: string): StubDockerMatcher {
  return (call) => call.args[0] === command;
}

/** Matcher factory: calls whose argv contains every given token, in any position. */
export function stubDockerArgsInclude(...tokens: string[]): StubDockerMatcher {
  return (call) => tokens.every((token) => call.args.includes(token));
}

/** Normalize a responder (static partial or function) into a full result, or `undefined`. */
function resolveResponder(
  responder: StubDockerResponder,
  call: StubDockerCall,
): StubDockerResult | undefined {
  const partial = typeof responder === "function" ? responder(call) : responder;
  if (partial === undefined) return undefined;
  return {
    stdout: partial.stdout ?? "",
    stderr: partial.stderr ?? "",
    exitCode: partial.exitCode ?? 0,
  };
}

/** Tame default answers: enough for detection, listing, pull/run/stop/rm, and logs. */
function defaultResponse(call: StubDockerCall): StubDockerResult {
  if (call.args[0] === "version") {
    return {
      stdout:
        "Client:\n Version:           27.0.0\n API version:       1.46\nServer:\n Version:           27.0.0\n",
      stderr: "",
      exitCode: 0,
    };
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

/**
 * Create a stub Docker process runner. `initial`, when given, is a catch-all responder checked
 * after scripted rules (returning `undefined` falls through to the defaults). Recording happens
 * before responding, so a responder that throws still leaves its call in `calls`.
 */
export function createStubDocker(initial?: StubDockerResponder): StubDocker {
  const calls: StubDockerCall[] = [];
  const rules: { matcher: StubDockerMatcher; responder: StubDockerResponder }[] = [];
  let dockerAvailable = true;

  const process: ProcessRunner = {
    async run(file, args, options) {
      const call: StubDockerCall = {
        file,
        args: [...args],
        ...(options?.env ? { env: { ...options.env } } : {}),
      };
      calls.push(call);
      for (const rule of rules) {
        if (!rule.matcher(call)) continue;
        const result = resolveResponder(rule.responder, call);
        if (result !== undefined) return result;
      }
      const initialResult = initial ? resolveResponder(initial, call) : undefined;
      return initialResult ?? defaultResponse(call);
    },
  };

  return {
    calls,
    process,
    which(name) {
      return dockerAvailable && name === "docker" ? "docker" : null;
    },
    on(matcher, responder) {
      rules.push({ matcher, responder });
    },
    reset() {
      calls.length = 0;
      rules.length = 0;
    },
    setDockerAvailable(available) {
      dockerAvailable = available;
    },
  };
}

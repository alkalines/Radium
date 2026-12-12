import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TRPCClientError } from "@trpc/client";
import { connectWorkerControl } from "./control.js";
import { WorkerAuthError, WorkerProtocolError, type WorkerMetadata } from "./protocol.js";
import type { WorkerState } from "./auth/state.js";

type Handlers = { onData: (event: unknown) => void; onError: (error: unknown) => void };

const mock = vi.hoisted(() => ({
  socket: undefined as
    | {
        url: () => Promise<string>;
        connectionParams: () => Promise<Record<string, string>>;
        onClose: (cause?: { code?: number }) => void;
      }
    | undefined,
  connectionChanged: undefined as ((state: { state: string; error: unknown }) => void) | undefined,
  headers: undefined as (() => Promise<Record<string, string>>) | undefined,
  downlink: undefined as Handlers | undefined,
  subscriptions: 0,
  current: vi.fn(),
  tokens: { token: vi.fn(), invalidate: vi.fn() },
  socketClose: vi.fn(),
  wsClose: vi.fn(),
  unsubscribeDownlink: vi.fn(),
  unsubscribeConnection: vi.fn(),
}));

vi.mock("@trpc/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@trpc/client")>();
  return {
    ...actual,
    createWSClient: (options: typeof mock.socket) => {
      mock.socket = options;
      return {
        connectionState: {
          subscribe: ({ next }: { next: typeof mock.connectionChanged }) => {
            mock.connectionChanged = next;
            return { unsubscribe: mock.unsubscribeConnection };
          },
        },
        connection: { ws: { close: mock.wsClose } },
        close: mock.socketClose,
      };
    },
    httpBatchLink: (options: { headers: typeof mock.headers }) => {
      mock.headers = options.headers;
      return () => () => undefined;
    },
    wsLink: () => () => () => undefined,
    splitLink: () => () => () => undefined,
    createTRPCClient: () => ({
      worker: {
        current: { query: mock.current },
        downlink: {
          subscribe: (_input: unknown, handlers: Handlers) => {
            mock.subscriptions += 1;
            mock.downlink = handlers;
            return { unsubscribe: mock.unsubscribeDownlink };
          },
        },
      },
    }),
  };
});

vi.mock("./auth/token.js", () => ({ createMachineTokenFetcher: () => mock.tokens }));

const identity = { workerId: "worker", keyId: "key", workspaceId: "workspace", identityEpoch: 1 };
const state = {
  setup: { serverUrl: "https://radium.example" },
  identity,
} as unknown as WorkerState;
const worker: WorkerMetadata = { ...identity, name: "Test", status: "active" };

function trpcError(code: string) {
  return new TRPCClientError(code, {
    result: { error: { message: code, code: -32000, data: { code } } },
  } as never);
}

const open = () => mock.connectionChanged?.({ state: "pending", error: null });
const sync = () => mock.downlink?.onData({ id: "1", data: { type: "sync", reset: false } });

beforeEach(() => {
  mock.subscriptions = 0;
  mock.tokens.token.mockResolvedValue("machine-token");
  mock.current.mockResolvedValue(worker);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

test("reports connected only once the socket is open and worker.current matches this identity", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  expect(onStatus).not.toHaveBeenCalledWith({ status: "connected", worker });

  open();
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({ status: "connected", worker }),
  );

  for (const foreign of [
    { ...worker, workerId: "other" },
    { ...worker, workspaceId: "other" },
    { ...worker, identityEpoch: 2 },
  ]) {
    const checks = mock.current.mock.calls.length;
    mock.current.mockResolvedValueOnce(foreign);
    sync();
    await vi.waitFor(() => expect(mock.current).toHaveBeenCalledTimes(checks + 1));
    await vi.waitFor(() =>
      expect(onStatus).toHaveBeenLastCalledWith({
        status: "disconnected",
        reason: "identity_unavailable",
      }),
    );
  }

  sync();
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({ status: "connected", worker }),
  );
  mock.connectionChanged?.({ state: "connecting", error: new Error("closed") });
  expect(onStatus).toHaveBeenLastCalledWith({ status: "disconnected", reason: "transport" });
  await control.close();
});

test("the first socket attempt reports connecting and failed attempts report transport", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  mock.connectionChanged?.({ state: "connecting", error: null });
  expect(onStatus).toHaveBeenLastCalledWith({ status: "disconnected", reason: "connecting" });
  mock.connectionChanged?.({ state: "connecting", error: new Error("refused") });
  expect(onStatus).toHaveBeenLastCalledWith({ status: "disconnected", reason: "transport" });
  expect(control.diagnostics()).toEqual({
    socketConnected: false,
    authenticated: false,
    identityAvailable: false,
    tokenExchangePending: false,
    connectionRetries: 1,
  });
  await control.close();
});

test("calls carry the bearer token and the socket sends it as connectionParams", async () => {
  const control = connectWorkerControl(state, vi.fn());
  await expect(mock.headers?.()).resolves.toEqual({ authorization: "Bearer machine-token" });
  await expect(mock.socket?.connectionParams()).resolves.toEqual({ token: "machine-token" });
  await expect(mock.socket?.url()).resolves.toBe("wss://radium.example/api/ws");
  expect(control.diagnostics().authenticated).toBe(true);
  await control.close();
});

test("token exchange failures report whether the identity was refused or the server unreachable", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  mock.tokens.token.mockRejectedValueOnce(new WorkerAuthError("UNAUTHORIZED"));
  await expect(mock.socket?.connectionParams()).rejects.toThrow(WorkerAuthError);
  expect(onStatus).toHaveBeenLastCalledWith({
    status: "disconnected",
    reason: "identity_unavailable",
  });

  mock.tokens.token.mockRejectedValueOnce(new WorkerProtocolError("request failed"));
  await expect(mock.headers?.()).rejects.toThrow(WorkerProtocolError);
  expect(onStatus).toHaveBeenLastCalledWith({
    status: "disconnected",
    reason: "token_http_failed",
  });
  // A socket failure caused by the exchange keeps the more specific reason.
  mock.connectionChanged?.({ state: "connecting", error: new Error("no token") });
  expect(onStatus).toHaveBeenLastCalledWith({
    status: "disconnected",
    reason: "token_http_failed",
  });
  await control.close();
});

test("a token the server refuses on worker.current reports verifier rejection", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  mock.current.mockRejectedValueOnce(trpcError("UNAUTHORIZED"));
  open();
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({
      status: "disconnected",
      reason: "verifier_auth_rejected",
    }),
  );
  await control.close();
});

test("a transient recheck failure after verification keeps the Worker connected", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  open();
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({ status: "connected", worker }),
  );

  // One transport-flavored recheck failure: no disconnect, identity stays available.
  const calls = onStatus.mock.calls.length;
  mock.current.mockRejectedValueOnce(new Error("connection reset"));
  sync();
  await vi.waitFor(() => expect(mock.current).toHaveBeenCalledTimes(2));
  // Let the failed check settle, then confirm no disconnected status was ever reported.
  await vi.waitFor(() => expect(control.diagnostics().identityAvailable).toBe(true));
  expect(onStatus.mock.calls.length).toBe(calls);
  expect(onStatus).toHaveBeenLastCalledWith({ status: "connected", worker });

  // The next successful recheck reports connected again with the same identity.
  sync();
  await vi.waitFor(() => expect(mock.current).toHaveBeenCalledTimes(3));
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({ status: "connected", worker }),
  );
  expect(onStatus).not.toHaveBeenCalledWith({ status: "disconnected", reason: "transport" });
  await control.close();
});

test("a transport failure before any verification still reports disconnected", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  mock.current.mockRejectedValueOnce(new Error("connection refused"));
  open();
  await vi.waitFor(() =>
    expect(onStatus).toHaveBeenLastCalledWith({ status: "disconnected", reason: "transport" }),
  );
  expect(control.diagnostics().identityAvailable).toBe(false);
  await control.close();
});

test("the server's 4401 close drops the cached token so the reconnect authenticates afresh", async () => {
  const control = connectWorkerControl(state, vi.fn());
  mock.socket?.onClose({ code: 1006 });
  expect(mock.tokens.invalidate).not.toHaveBeenCalled();
  mock.socket?.onClose({ code: 4401 });
  expect(mock.tokens.invalidate).toHaveBeenCalledTimes(1);
  await control.close();
});

test("downlink notices reach listeners; sync and worker notices re-check the identity", async () => {
  const control = connectWorkerControl(state, vi.fn());
  const notices: string[] = [];
  control.onNotice((notice) => notices.push(notice));
  open();
  await vi.waitFor(() => expect(mock.current).toHaveBeenCalledTimes(1));

  mock.downlink?.onData({ id: "2", data: { type: "entry", data: { notice: "tasks" } } });
  mock.downlink?.onData({ id: "3", data: { type: "entry", data: { notice: "trust" } } });
  expect(mock.current).toHaveBeenCalledTimes(1);
  sync();
  await vi.waitFor(() => expect(mock.current).toHaveBeenCalledTimes(2));
  expect(notices).toEqual(["tasks", "trust", "sync"]);
  await control.close();
});

test("an ended downlink resubscribes; a refused socket token reconnects the socket", async () => {
  vi.useFakeTimers();
  const control = connectWorkerControl(state, vi.fn());
  expect(mock.subscriptions).toBe(1);
  mock.downlink?.onError(trpcError("UNAUTHORIZED"));
  expect(mock.wsClose).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(mock.subscriptions).toBe(2);
  await control.close();
});

test("close is idempotent and stops the downlink and socket", async () => {
  const onStatus = vi.fn();
  const control = connectWorkerControl(state, onStatus);
  await control.close();
  await control.close();
  expect(onStatus).toHaveBeenLastCalledWith({ status: "disconnected", reason: "shutdown" });
  expect(mock.unsubscribeDownlink).toHaveBeenCalledTimes(1);
  expect(mock.unsubscribeConnection).toHaveBeenCalledTimes(1);
  expect(mock.socketClose).toHaveBeenCalledTimes(1);
});

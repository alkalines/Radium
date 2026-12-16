# Radium Worker

The Worker package implements local machine identity setup, one authenticated outbound connection to the Radium server (`packages/server`: tRPC over HTTP and the `/api/ws` WebSocket), and local file/Bash execution. An ACP stdio agent host and local CLI usage sync are kept in the package but not started until the server gains their APIs (T9). It opens no inbound listener and never receives deployment/admin credentials.

## Setup and run

Obtain a setup code (`radium-worker-v3.`) from **Chatroom → Workers** in the website. Only
workspaces with encryption keys can add Workers, so every setup code also pairs the Worker
(below).
The whole code is a one-time secret. Run setup in a terminal to paste it into a
masked `@clack/prompts` input, or pipe it on stdin for automation. It is never
accepted as a command-line value or read from the Worker's environment:

```bash
# Interactive setup (masked input)
bun run --cwd packages/worker setup

# Pipe the code from a protected source; it is not echoed or logged.
printf '%s\n' "$SETUP_CODE" | bun run --cwd packages/worker setup

# Pair again with a pairing code (Workers → `…` → Pair), e.g. after a failed pairing or a new owner key.
bun run --cwd packages/worker pair

bun run --cwd packages/worker start
```

`start` refuses to run an unpaired Worker and tells you to run `pair`: every command must carry
the workspace owner's signature, which only a paired Worker can verify.

Workers enrolled with the previous (Convex) backend must enroll again: `start` refuses their
state file and says so. Run `radium-worker forget --yes`, then `setup` with a new setup code.

For development, root `bun run dev` also starts the Worker using Bun's `--watch`
mode in its own pane. Imported file changes restart the process. Use
`bun run dev:worker` to run only this watcher after enrollment. For a long-lived Worker that
must not restart on source changes — any use other than developing the Worker/local-ai/contracts
sources themselves — run standalone `start` in its own terminal instead. Without local
enrollment, or without pairing, the Worker reports a startup error; the root command's
other processes continue.
Restarts discard in-memory edit snapshots and previews, and claimed tasks with
unknown outcomes are not automatically rerun.

Phase-9 recipient bindings require matching Web, backend and Worker upgrades before normal encrypted work resumes. New Worker ACP output and durable tool receipts refuse unbound current chat epochs; opening the chat in an unlocked updated browser creates a fresh bound epoch. Historical ciphertext is not rewritten. Older Workers do not enforce the new chat-ID/audience binding and must not remain connected after this rollout.

Run `bun run --cwd packages/worker cli` for an interactive command menu, or
`bun run --cwd packages/worker cli --help` for command/option help.

| Command                   | Purpose                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `setup` / `add-token`     | Enroll with a one-time setup code; refuses to overwrite an identity.                                           |
| `pair`                    | Pair an enrolled Worker with new end-to-end encryption keys from a pairing code (Workers → `…` → Pair).        |
| `start`                   | Run the authenticated server connection and consume sealed file/Bash tasks. Requires pairing.                  |
| `status`                  | Inspect local enrollment state and identifiers; no network access.                                             |
| `refresh`                 | Recover pending identity if needed, then verify a fresh access-token exchange. Prints expiry, never the token. |
| `forget` / `forget-token` | Remove local identity and credentials. Does not revoke the server record.                                      |

Commands and aliases are available as package scripts, for example
`bun run --cwd packages/worker add-token`, or through `cli add-token`.
Stop the Worker before forgetting its identity: a running process has an in-memory
copy of its key. Revoke the remote Worker on the Workers page to remove its authority.
Interactive removal asks for confirmation; automation requires `forget --yes`.

The setup command validates the server origin (any HTTP(S) origin without credentials, path,
query or fragment; plain HTTP to a non-loopback host prints a warning at setup and start, since
credentials then cross the network unencrypted), creates a P-256 key pair and stable request ID,
and durably saves them before contacting the server. State defaults to `~/.radium-worker`; pass
`--state-dir PATH` to any command to select another location. The state
directory is secured to mode `0700`, and its state file is created atomically with
mode `0600`. Existing state is never replaced by a new key. The setup token is
kept in memory only for initial enrollment and is omitted from saved state.
Reading or forgetting an identity with a missing state directory does not create
that directory; reading returns no identity and forgetting is a no-op.
The private key uses the OS credential store by default; headless hosts can select
the protected-file fallback described in [Credential storage](#credential-storage).

Setup always attempts proof-bound recovery before enrollment. If a completion
response was lost, run `start` with the existing pending state to recover the
committed identity, even if the setup token has since expired. If recovery says
the enrollment was not completed, rerun `setup` with the still-valid original
setup code to retry with the same saved key and request ID. A pending state does
not contain the setup token, so it cannot start a new enrollment on its own.
If the server confirms enrollment was never completed and the original setup code
has expired, forget the pending local state and generate a new code on the Workers
page. Preserve pending state until recovery has been attempted: its key is what
recovers a successful enrollment whose response was lost.

**End-to-end encryption pairing.** The server dispatches work only to a **paired** Worker
([Keys § Workers](../../docs/deprecated/E2EE/Keys.md#workers)). A setup code, or a
`radium-worker-pair-v1.` pairing code for an already enrolled Worker (`pair`, masked prompt or
stdin), carries a 32-byte pairing secret and the owner's identity key. The Worker generates an
encryption key and a signing key and publishes the public keys with its signature and a MAC
under the pairing secret (`worker.publishKeys`). Only after the server accepts them does it save
their seeds in the credential store next to the machine key (covered by `forget`) and pin the
owner in `worker-state.json`, so a refused publish keeps the previous keys. The owner's
browser checks the MAC while unlocked and certifies the Worker in the signed roster. Restart a
running Worker after pairing to use the new keys. A pairing code for another Worker or
workspace is refused.

A paired Worker verifies the roster against the pinned owner and records the highest roster
version in `e2ee-marks.json`. If the owner's key changes, the server serves an older roster,
or the roster no longer lists the Worker (revoked or re-paired), it refuses all commands and
logs a fixed reason; pair it again with a new code.

`start` creates one tRPC client of the server. Access tokens (5 minutes) come from
challenge/proof exchanges (`worker.auth.challenge` / `worker.auth.complete`) and are cached
until 120 seconds before they expire. Queries and mutations go over batched HTTP with
`Authorization: Bearer`; the `worker.downlink` subscription goes over the `/api/ws` socket,
which sends the token as `connectionParams`. Ahead of token expiry the server asks the client
to rotate to a fresh-token socket (make-before-break: the replacement opens while the old socket
still serves, subscriptions hand off, and the old socket drains), so a healthy Worker never
visibly disconnects on the 5-minute cadence. The server still closes the socket with code 4401
when the Worker is revoked, and as a fallback at expiry if rotation could not complete; the
client then reconnects with a fresh token and resumes the downlink either way. The Worker
reports `connected` only when the socket is open and
`worker.current` returns active metadata matching the saved identity, re-read on every downlink
`sync` and `worker` notice. Once verified, a transiently failed recheck keeps reporting the last
verified identity and retries with backoff instead of flapping offline; refused tokens and stale
or foreign metadata still disconnect at once. Disconnected status includes a fixed, sanitized reason code:

| Reason                   | Meaning and next check                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `token_http_failed`      | The Worker could not obtain an access token. Check server availability and run `refresh`.                 |
| `verifier_auth_rejected` | The server rejected a token it issued. Check that its Worker issuer keys did not change and clocks agree. |
| `identity_unavailable`   | The server does not admit this identity (revoked or stale). Check its status in Chatroom → Workers.       |
| `transport`              | The server connection is down. Check the configured URL and network/proxy/firewall connectivity.          |
| `shutdown`               | The local Worker control client was stopped.                                                              |

The CLI prints these safe reasons and guidance; it never prints raw errors,
response bodies, or tokens. A failed identity check is retried with jittered
exponential backoff from 5 to 60 seconds; a downlink `sync` retries at once.
Repeated denial remains disconnected, including after owner revocation.
Native editing is loaded lazily when a valid request supplies its server-selected
directory. Filesystem operations stay local. The Worker opens no inbound HTTP listener.

The downlink carries change notices only: on `tasks` (and `sync`) the Worker re-reads
`worker.tasks.assigned`, on `trust` (and `sync`) `worker.trustState`. Notices are best effort,
so assigned tasks are also re-read every 30 seconds.

While connected, `start` also reports presence through `worker.reportPresence` on connect and every 20 seconds (`WORKER_HEARTBEAT_INTERVAL_MS` in `contracts/worker/presence`). The report carries only the Worker's temp directory, `radium` under the OS temp folder (`/tmp` on Linux, `$TMPDIR` on macOS, `%TEMP%` on Windows), which `start` creates if missing. The website shows a Worker as online for 60 seconds after its last report, and chats without a Project folder for this Worker run in that temp directory. Presence is advisory and never authorizes tasks; failed reports are ignored and retried on the next heartbeat.

While connected, `start` also samples bounded machine metrics (CPU deltas — from `/proc/stat` on Linux, where iowait counts as idle, since `os.cpus()` drops that field and phantom-reports deep-idle cores at 100% — RAM, disk throughput and per-mount space for real mounted partitions only — block-device partitions and `/dev/mapper` volumes, one entry per device; snap/loop, overlay, FUSE and network mounts are skipped — and GPU devices where the host exposes them) and reports them through `worker.machineMetrics.report` on connect and then on a local cadence (`src/metrics/`). The cadence defaults to 20 seconds, aligned with the presence heartbeat, and can be set with `RADIUM_WORKER_METRICS_INTERVAL_MS` (milliseconds; invalid or non-positive values fall back to the default, values below the 10-second floor are clamped up to it, and a bad value never stops the Worker). Sampling is emit-only: the server never queries, configures, or acknowledges it, there is no metrics downlink notice, and a failed or rejected report is dropped silently without affecting presence, tasks, or ACP. A source the host does not expose (no GPU tooling, no disk counters) is reported as unavailable for that section only, never as fabricated zeroes, and the first tick after start omits CPU/disk rates rather than computing them from a zero baseline. GPU collection probes only what the host already has and installs nothing: `nvidia-smi` query output when present (fixture-tested with recorded CSV output, including `N/A` fields, not hardware-verified) and the amdgpu sysfs tree under `/sys/class/drm` otherwise, with AMD marketing names taken from a once-per-process cached `rocm-smi --showproductname` lookup matched by PCI device id when the host has `rocm-smi` (sysfs carries only hex PCI ids; also fixture-tested; no vendor tool output in this feature has been verified on real GPU hardware). Metrics state is kept only in memory for delta calculations, so `forget` has no metrics file to delete.

Local coding-CLI usage upload (`src/usage/`, [Local CLI usage](../../docs/deprecated/observability.md#local-cli-usage-ccusage)) is not started until the server provides its usage API (T9).

`status` is a local, network-free inspection. For a completed identity, `refresh`
performs a fresh challenge/token exchange without changing the saved key,
identity, or remote Worker registration; it prints only the token expiry. A pending
enrollment can be completed and saved during recovery, so that case can update local
identity state. Successful `refresh` confirms that the server issues tokens to this
Worker; only `start` exercises the socket and the authenticated `worker.current` query.

The setup code's `serverUrl` is treated as an explicit origin and is never
rewritten. Authentication and pairing requests reject redirects, are time-bounded
and size-limited. Setup codes, proofs, access tokens, private keys, and response
bodies are not logged.

## ACP agents

The ACP host is not started until the server provides the ACP API (T9); this section describes
its behavior once it is. Configure ACP agents in **Settings → ACP** (`/chatroom/acp`) as the
workspace owner. Definitions are delivered to every enrolled Worker in that workspace;
there is no local agents file or separate CLI agent configuration. Chat commands
select only a configured agent ID and directory, never an executable, arguments
or environment.

Each Worker validates enabled definitions, resolves the command on its own
`PATH` (or checks that an explicit path is an executable file), then probes
present commands with ACP `initialize` and stops the probe process. Missing
commands are reported as **Not on PATH** without spawning. Failed validation or
initialization is shown on the ACP settings page, along with version, capabilities and
authentication actions. Workers re-probe when definitions change and on
reconnect, not on a polling loop. Registry choices fill pinned `npx`/`uvx`
launch commands or the binary command to install on each Worker's `PATH`;
Radium does not download binary archives.

A paired Worker first verifies each definition's owner signature. A bad or non-owner signature,
a rolled-back or equivocated definition, or one dated more than 5 minutes in the Worker's future
marks the agent unauthorized until the owner saves it again. When the roster or connection is
unavailable the agent stays pending instead and verification is retried every second, without
re-probing until it can complete.

`start` launches one process per agent lazily when needed. Processes stop after
15 idle minutes; active turns and approval/question waits prevent idle stop.
Editing a definition applies it to new commands while an existing turn finishes
on its original process; the superseded process stops once idle. Removing or
disabling a definition leaves existing Sessions bound to that ID, but new
prompts fail with `Agent removed`.

To add the real scripted test agent, choose **Custom agent** on the ACP settings page:

- Name: `Scripted ACP agent`; Agent ID: `scripted`
- Command line:
  `bun "/absolute/path/to/packages/worker/src/acp/test-agent.ts" --store "/absolute/path/to/sessions.json"`
- Environment: empty; Enabled: on

The form parses that line into `command: bun` and an argument array starting
with the absolute `src/acp/test-agent.ts` path. `bun` must be on the Worker's
`PATH`, and both paths refer to that Worker's filesystem. A persistent store
lets the script reload its Sessions after a definition change or Worker restart.

Agents run with the Worker's OS permissions: their session directory is not a sandbox (a definition may instead declare the Docker Sandboxes backend below, chosen per session). Child environment inherits the local user's agent credentials but excludes `RADIUM_*` and `CONVEX_*`. Configuration rejects executable lookup, loader, proxy and TLS-trust overrides (`PATH`, `LD_*`, `DYLD_*`, Node/Bun options, proxy variables, and related runtime variables). Agent stdout belongs exclusively to ACP JSON-RPC; stderr stays in a bounded 64 KiB local diagnostic ring and is never sent to the server.

The server owns authorization, commands, durable interaction answers and session metadata, and stores only sealed content. The Worker follows its pending commands, warm Sessions, answered interactions, agent definitions and Gateway state by re-reading them on the matching downlink notice, on `sync` and every 30 s, claims commands before execution, verifies each one (and every definition, binding and chat key) against the paired owner's signatures, retries lifecycle delivery without repeating agent work (a tRPC 4xx refusal is final), normalizes agent notifications, and relays bounded sealed frames only while a session is warm. Cold turns retain content locally; opening a session loads/replays or resumes the agent's own history. A Worker restart fails previously claimed work rather than resending prompts. Agent crashes fail active turns with `Agent process exited`; the next command starts the agent lazily with backoff. Env-form Gateway-profile agents reach the Gateway at the server origin plus `/api/openai/v1`.
Providers-capable agents without Gateway env rows are instead redirected over ACP (below).

Stable ACP v1 session/config/mode/list/load/resume/close/delete, permission and form/URL elicitation are supported; fork uses the SDK unstable method only when advertised. Filesystem/terminal client capabilities are disabled, MCP servers are empty, and prompts carry text/resource links only. Chatroom provides agent selection, Sessions and authentication; Gateway-profile agents are launched with the Worker's Gateway key (see below). Binary archive installation, terminal login and attachments remain outside this implementation.

When a definition's Gateway profile has no env rows and the agent advertises `agentCapabilities.providers`, the Worker instead redirects the agent at spawn: after `initialize` and before the first `session/new`/`session/load` it calls `providers/list` (also at probe time, reported on `worker_agents.providers` — probing never calls `providers/set`), then `providers/set` for the first provider supporting a Gateway protocol (`openai` or `anthropic`; required providers first) with the unified Gateway base URL (`<origin>/api/v1` for `openai`, `<origin>/api` for `anthropic`, whose agents append `/v1/...` themselves) and the Worker key in the `Authorization`/`x-api-key` headers, then `providers/disable` for every other non-required provider. The key travels only over the ACP stdio connection — never the child environment or launch arguments — and configuration is process-scoped. If listing/setting fails, no provider supports a Gateway protocol, or a required provider cannot be redirected, the spawn fails with a fixed reason and the agent never falls back to its native provider. Definitions with Gateway env rows keep the env-template profile unchanged. Per-agent model catalogues still apply: for example Claude Agent rejects model lists with no Claude-compatible model, and Codex sends its configured model name, so a redirect can fail explicitly at session creation when the workspace's Gateway models do not match what the agent accepts.

The real SDK fixture is available as `bun run test-agent --store /tmp/acp-sessions.json` (or `bun src/acp/test-agent.ts`). Prompt keywords exercise `permission`, `question`, `link`, `slow`, `refuse`, `crash`, and `auth`; the default script emits messages, thoughts, a tool, a plan, usage and a title. Add `--require-auth` to require the `scripted` authentication method before `session/new`. The optional store persists sessions and authentication for replay after process/host restart. `--providers '<JSON>'` (with `--providers-log <path>`, `--providers-set-error`, `--providers-replay`) makes the fixture advertise and serve ACP configurable providers for redirect tests.

## Docker Sandboxes (optional)

If Docker Sandboxes (`sbx`, version 0.39.0 or newer) is installed on the Worker machine, the Worker reports its availability and version beside presence and agent reports; detection never installs, updates, or signs in to anything, and Workers without `sbx` behave exactly as before. Two optional backends use it, both per-session microVMs with the session directory mounted at its real path and deny-by-default networking, created lazily and removed on session end (plus startup cleanup of this Worker's orphaned Radium sandboxes):

- **ACP sandbox sessions:** a definition may declare a sandbox block (kit/image, in-sandbox launch command, network allowlist) beside its host launch line in Settings → ACP; the picker then offers `<Agent> · Sandbox`, and that session's agent runs via `sbx exec -i` inside the VM. Host credentials, `RADIUM_*` values, and the Worker Gateway key never enter the sandbox environment or launch arguments (only the definition's own non-secret env passes, explicitly), so an env-form Gateway-profile sandbox session needs a declared credential binding or it fails with a fixed reason instead of running on the host; a redirect-form Gateway sandbox session needs no binding — the provider is configured over the in-sandbox ACP connection and the Gateway host joins the network allowlist. Cloud sandboxes are never used.
- **Native sandbox chats:** a built-in chat may select Sandbox execution for its Worker; approved file writes and Bash commands then run inside a per-(chat, directory) sandbox created from `RADIUM_WORKER_SANDBOX_KIT` (default: sbx's built-in `shell` agent; set the variable empty to disable) with extra allowed hosts from comma-separated `RADIUM_WORKER_SANDBOX_NETWORK`. Reads and edit previews are still computed by the Worker over the mounted directory (they write nothing), sandbox Bash is stateless between calls, and a sandbox-required call that cannot run in the VM fails with a fixed code — it never falls back to host execution.

Known limits: a sandbox cannot reach host-loopback services (dev servers, local-AI engines on this machine); the mount is the blast radius for file writes, so mounting a broad root such as `$HOME` mounts everything under it; Gateway-profile sandbox agents depend on an sbx-side credential binding being provisioned for the declared secret/host; indexed agent sessions opened from Home always open under the host backend. The selection's directory is the host source: sbx mounts it as the primary workspace at its real path (signed host cwd values keep resolving) and again as an additional mount at `/home/agent/workspace`, the canonical guest workspace advertised as `WORKSPACE_DIR` — native Bash runs there, and tools/kits expecting the conventional path find the project. (sbx rejects remapping the primary mount itself; kits that refuse the additional mount fall back to that mount plus a guest symlink, and pre-existing sandboxes keep the symlink.) First sandbox creation per kit resolves/pulls the kit image and can take minutes on a slow connection — the Worker allows for that instead of failing the first call. Real-microVM behaviour is verified on owner hardware only — CI proves the Worker's `sbx` argv and lifecycle with a fake binary (`src/sandbox/fake-sbx.ts`), not Docker's isolation.

## Edit Tasks

`start` always consumes file and foreground Bash tasks; the execution directory comes from the
Chatroom's owner-authorized dispatch, not a CLI option. The Worker runs only sealed tasks
authorized by the workspace owner's signature (a per-call approval, or the chat's standing
grant for Read) and takes the directory from that signed data. Both signatures also cover the
chat key the durable receipt is sealed to, so a swapped or stripped receipt is refused. A standing
Read grant is accepted for 7 days after it was issued (`WORKER_GRANT_TTL_MS`; refused as
`GRANT_EXPIRED`, as is a grant dated more than 5 minutes in the Worker's future); the browser
re-signs the user's approved selection before then, otherwise open the chat and approve the Worker
selection again. The signed request carries `directory`, an absolute path on the target Worker. The Worker
canonicalizes the selected directory and confines edit paths to it; no local
directory allowlist is part of the contract. The native service is loaded only for
the first valid directory request. The edit tool supports reads that record native
snapshot provenance, staged patch previews, explicit application of a preview ID,
and session disposal. See
[native editing](../../docs/Worker/Native_Tools.md) and
[backend messaging](../../docs/deprecated/Worker/Tasks.md) for contracts, bounds and limitations.

There is no public dispatch API; the Chatroom composer can save an owner-only Worker
selection and independent Read/Edit/Create/Bash preferences. The backend derives the directory: the chat Project's folder for that Worker, else the Worker's reported temp directory.
Chatroom exposes those tools to the model for owner requests; Edit/Create/Bash require
approval (signed by the owner's identity key for paired Workers) and operation-constrained
staging/application. See [Chatroom integration](../../docs/deprecated/Worker/Chatroom.md) and
[sealed tasks](../../docs/deprecated/Worker/Tasks.md#sealed-tasks-paired-workers). Sessions
are bound to a canonical directory and isolated by workspace, owner, chat and
runner session ID. A directory change during a live session fails with
`SESSION_DIRECTORY_CHANGED`; close it with its bound directory before reusing the
session ID elsewhere, which starts with fresh snapshots. At most 64 live edit
sessions are retained across all directories. Stored legacy tasks may omit
`request.directory`; those tasks fail with `DIRECTORY_REQUIRED` and never fall back
to the Worker current directory. Results may contain file
contents and diffs and are retained only in short-lived task records. No tool input
or output is printed to the terminal. Worker claims each task before touching files,
serializes edits, and retries only completion delivery. Process restart discards
snapshots/previews. Claimed tasks with unknown outcomes are never automatically
rerun; inspect the files and issue new read/preview requests.

The path policy is not an OS sandbox or a lock against other local processes changing
files. Deployed request/result transport remains unverified; local native, consumer
and backend authorization tests are separate.

## Chatroom Bash commands

Enable **Bash commands** in the prompt's Worker tools. The command runs in the backend-derived directory (Project folder or this Worker's temp directory).
Each model command needs signed user approval. `start` consumes
foreground Bash and file tasks over the same authenticated control connection.
Commands use native `Shell`, the Worker's OS permissions and inherited environment;
the directory is cwd, not a sandbox. Timeout defaults to 30 seconds (range 1–30).
Final output is bounded to a 32 KiB JSON receipt with exit/timeout/truncation
metadata and appears in the existing Chatroom tool display.

Only receipt delivery retries; an unknown command outcome must never be
automatically rerun. Shutdown aborts shell execution. Restart discards shell state
and pending local receipts. Background jobs, PTYs, services and user cancellation
remain planned. See [Bash execution](../../docs/Worker/Bash_Tool.md) for the complete
implemented contract and upstream reference.

## Credential storage

The durable authentication credential is the Worker's P-256 private key. Access
JWTs remain in memory and are renewed through fresh signed challenges.
`@napi-rs/keyring` stores the private key in the OS credential store. On Linux the
Worker explicitly selects the durable Secret Service backend, requiring an
available, unlocked Secret Service/keyring; macOS uses Keychain and Windows uses
Credential Manager. Linux Secret Service save/read/forget/re-enrollment has been
verified locally with isolated temporary credentials; macOS and Windows integration
remains unverified.
The adapter accepts both `null` and `undefined` for missing native entries; this
allows initial setup and fresh enrollment after `forget` without treating an empty
keyring entry as a conflicting key. A genuinely different saved key is still rejected.

Set `RADIUM_WORKER_CREDENTIAL_STORE` before initial setup:

| Value               | Policy                                                               |
| ------------------- | -------------------------------------------------------------------- |
| `keyring` (default) | Require the OS store; fail if unavailable.                           |
| `auto`              | Try the OS store; allow a protected-file fallback during creation.   |
| `file`              | Explicitly use a local private-key file, without encryption at rest. |

For example, on a headless host:

```bash
RADIUM_WORKER_CREDENTIAL_STORE=file bun run --cwd packages/worker setup
```

The selected backend is saved with the recovery metadata and printed by setup,
`status`, and `start`. `worker-state.json` (version 4) contains public/recovery
metadata, never the private JWK. In file mode the key is stored separately as
`.worker-credential-<requestId>.json`, with mode `0600` inside the `0700` state
directory. This is a permissions-based fallback, not encrypted storage.
These file protections use POSIX ownership/modes; Windows ACL hardening is not implemented.
When the owner turns on Gateway access for the Worker, its Gateway key is saved as
`.worker-gateway-key.json` (`{keyId, key}`, mode `0600`) in the same directory,
in every credential store mode. It is passed only to Gateway-profile ACP agents
(env expansion, or `providers/set` headers for redirect-form agents;
[Gateway mode](../../docs/deprecated/ACP/Agents.md#worker-gateway-key)), deleted when the server
reports access off, and wiped by `forget`.

Subsequent reads use the recorded backend; a missing or locked keyring
credential never causes creation of a replacement key or a downgrade. Reading a
saved identity with an explicit mode that conflicts with its backend is rejected. Changing this variable
does not relocate existing credentials.

`forget` deletes the selected OS/file credential and local metadata. Local file
overwriting is best-effort; it cannot guarantee erasure from snapshots, backups,
or copy-on-write storage. It does not revoke the remote identity.

## Development checks

### Source organization

| Path                                                                        | Responsibility                                                              |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `src/cli.ts`                                                                | Executable entry point and sanitized command-error output.                  |
| `src/cli/run.ts`                                                            | Lifecycle command dispatch and interactive menu.                            |
| `src/cli/options.ts`                                                        | Command aliases, option validation and help text.                           |
| `src/cli/input.ts`, `src/cli/prompt.ts`                                     | Protected setup input and terminal presentation.                            |
| `src/cli/start.ts`                                                          | Startup, status reporting and signal-driven shutdown.                       |
| `src/auth/enrollment.ts`                                                    | Initial enrollment and restart recovery using persisted keys.               |
| `src/auth/proof.ts`                                                         | Challenge validation and Worker-key proof signing.                          |
| `src/auth/token.ts`                                                         | Access-token exchange, cache and concurrent-refresh deduplication.          |
| `src/auth/state.ts`, `src/auth/credentials.ts`, `src/auth/private-files.ts` | Recovery metadata, credential adapters and protected local file operations. |
| `src/client.ts`                                                             | tRPC endpoints, error codes and the bounded one-shot HTTP client.           |
| `src/control.ts`                                                            | Server connection: token links, socket, downlink and identity checks.       |
| `src/tasks.ts`                                                              | Serialized file/Bash claims, local execution and completion receipts.       |
| `src/presence.ts`                                                           | Temp directory setup and connected-only presence heartbeats.                |
| `src/metrics/`                                                              | Machine-metrics collectors, sampler, transport, and cadence.                |
| `src/usage/`                                                                | Local CLI usage sync (not started until T9).                                |
| `src/acp/`                                                                  | ACP agent host (not started until T9).                                      |
| `src/e2ee/`                                                                 | Pairing, trust anchor (roster/identity verification) and rollback marks.    |
| `src/bash/`                                                                 | Native foreground shell sessions, deadlines and bounded output.             |
| `src/edit/`                                                                 | Directory routing, native snapshot/preview sessions and local path policy.  |
| `src/protocol.ts`                                                           | Setup/pairing code and origin validation, shared wire types.                |

`src/auth.ts` and `src/state.ts` retain small export facades for existing callers.
Future tool implementations should have their own domain modules and use the
control connection for coordination. Keep machine credentials and auth lifecycle
owned by `auth/`, outside executed workloads.

The server's [task coordination contract](../../docs/deprecated/Worker/Tasks.md) provides
assignment, claims and sealed completions. Task consumption runs on every `start`; the
dispatch selects each target-Worker directory. Chatroom file tools and durable stage receipts
are implemented, together with approved foreground Bash; managed jobs, terminals, additional
execution tools and recovery remain follow-up work.

### Commands

```bash
# Watch/restart the enrolled Worker independently of the web app and server
bun run dev:worker

bun run --cwd packages/worker test
bun run --cwd packages/worker test:unit tasks.sealed.test.ts
bun run --cwd packages/worker test:edit
bun run --cwd packages/worker test:bash
bun run --cwd packages/worker typecheck
```

`dev:worker` delegates to `bun run --cwd packages/worker dev` (`bun --watch`).
Enroll first. Root `bun run dev` already includes this watcher; use `dev:worker`
when starting the web app/server separately. Enrollment state lives
outside the watched source tree and survives process restarts. `--state-dir`
can be passed to the package's `dev` script just as with `start`.

The Worker takes the server's router type (`import type { AppRouter } from "server/trpc"`, a
type-only dev dependency) and the shared `contracts/worker/*` schemas, so changes to the
machine API are checked against the Worker at compile time. `@trpc/client`, `jose`,
`@clack/prompts`, `@napi-rs/keyring`, and pinned `@oh-my-pi/pi-natives@18.8.3` are direct
Worker dependencies.
Native engine tests run in Bun; auth/control/consumer tests run in Vitest. Install them with
`bun install --frozen-lockfile` from the repository root.

## Implemented and not implemented

Startup prints `Worker control connecting.` until an initial socket attempt finishes.
A failed attempt or loss of an established socket prints the transport diagnostic.
If startup remains incomplete, every 15 seconds the CLI checks the current socket,
authentication, identity availability, token-exchange activity and socket retry
count. These diagnostics contain no tokens, keys or task contents and stop after
connection or shutdown. Compare `dev:worker` with standalone `start` if only the
combined development command stalls.

`status` prints the saved server origin. Successful `refresh` checks token issuance only;
it does not prove the WebSocket is reachable.

- **Implemented:** P-256 key persistence, enrollment and recovery over
  `worker.auth.challenge` / `worker.auth.complete`, cached access tokens, the server
  connection with downlink notices and identity checks, OS credential storage with
  explicit protected-file fallback, interactive lifecycle CLI, and locally scoped
  native edit sessions with sealed task/result messaging, owner-only
  Chatroom file tools, signed write approvals, durable stage receipts, and
  sanitized control disconnect diagnostics.
- **Implemented locally:** approved foreground Bash commands, native shell sessions,
  bounded final output and deadline/shutdown cleanup. See the Bash guide above.
- **Not started until T9:** the ACP host and local CLI usage sync.
- **Not implemented:** background/PTY/service execution, eval, dispatched-task cancellation,
  ambiguous-outcome recovery, or OS sandboxing.
- **Known limitation:** TLS/proxy routing and recovery across separately deployed processes
  require deployment integration testing. See the
  [machine-authentication contract](../../docs/deprecated/Worker/Machine_Authentication.md).

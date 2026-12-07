---
name: code-practices
description: Write, refactor, review, lint, or test code in this project. Use for any coding task — new features, bug fixes, refactors, reviews, test writing, or lint/format fixes — and whenever deciding between inline code and a helper, typing boundaries, suppressing a lint or type error, or adding a dependency. Encodes the project's code-clarity rules, its custom Oxlint code-quality rules, and the OpenSpec-first workflow; complementary to the documentation skill (behavior writing) and the git-commits skill (commit shape).
---

# Code practices

Prefer straightforward code over both dense clusters and fragmented call chains. Optimize for understanding, not minimum line count or maximum abstraction.

## OpenSpec first, for everything

- Behavior lives in `openspec/specs/<capability>/spec.md` and planned behavior changes start as a change under `openspec/changes/<name>/` (proposal, delta specs, design, checkbox tasks) before code is written; implement task by task, then `openspec validate --all --strict`, then archive so the delta merges into the specs.
- Specs state observable behavior with WHEN/THEN scenarios mapped to tests. Implementation choices belong in the change's `design.md`, never in a spec. Pure refactors and pure docs changes may set `skip_specs: true` with the reason recorded — everything else needs scenarios before implementation.
- When you change behavior, update the owning spec in the same change. When you find code and spec disagree, surface the conflict instead of silently deciding which is correct.
- The `openspec-apply-change` / `openspec-propose` skills drive the workflow steps; this skill governs how the resulting code is written. See the documentation skill for writing the artifacts themselves.

## Structure and helpers

- Use descriptive names, ordinary control flow, and whitespace between meaningful phases. Avoid nested ternaries, clever expression chains, and packing unrelated work into one statement.
- Before adding a helper, search the owning domain and shared packages for the same behavior, including differently named equivalents. Reuse or extend a compatible helper without weakening its contract; never copy a helper into another file. Promote genuinely shared behavior to its nearest common owner, not a catch-all utilities module.
- Inline one-expression local helpers that only rename or forward a value. Keep a short helper when it names a meaningful formula or domain rule, preserves a type guard or callback identity, defines an API or test seam, or keeps three or more call sites in sync (`code-quality/no-tiny-functions` flags the inline case; formatting a wrapper over more lines does not justify it).
- Extract a function when it owns a meaningful policy, isolates a complex operation, or removes real duplication. A longer cohesive function can be clearer than several one-line functions; split by responsibility, not by an arbitrary line limit.
- Finish internal refactors by migrating callers and removing obsolete aliases. Keep a deprecated API only when an external contract or a documented compatibility window requires it, and explain that requirement at the declaration (`code-quality/no-deprecated-leftovers` flags leftovers for review).

## Types at boundaries

- Keep types explicit at boundaries. Use `unknown` for untrusted input and narrow or validate it before use; prefer existing public types and top-level `import type` declarations. In server and shared-contract code, `any` is an error, not a style choice.
- Avoid broad casts and non-null assertions as shortcuts. Never read a field through an unchecked inline cast — narrow or validate first (`code-quality/no-inline-cast-access`).
- Parse external data against its actual schema rather than adding a local `isRecord` that only checks the value is an object (`code-quality/no-local-is-record`); a shared, exported guard with a real contract is the exception.
- Prefer the named result type exported by the module that owns a function over reconstructing it with `ReturnType<typeof fn>` (`code-quality/prefer-named-return-types`).
- Use static imports unless lazy loading, optional loading, or runtime module selection is intentional (`code-quality/prefer-static-imports`).
- Type-check suppression is limited to a narrow `@ts-expect-error` with a reason of at least 10 characters (enforced by the typescript `ban-ts-comment` rule); never suppress to silence a design problem.

## Lint and format discipline

- Oxlint and Oxfmt are the workspace tools (`.oxlintrc.json`, `.oxfmtrc.json` at the root). Run lint and format checks from the root with root-relative paths and only on files in scope: `bun run lint <paths>`, `bun run format:check <paths>`, and `bun run format <paths>` to write.
- Fix lint errors and address warnings introduced by your change. Complexity (max 20), nesting depth (max 4), unused code, and similar warnings are review signals: simplify the logic or remove the dead code rather than shuffling it into helpers or renaming it to dodge the lint.
- Use an underscore prefix only for intentionally unused bindings required by a contract. Use `oxlint-disable-next-line` only for one specific rule on one specific line, with a comment explaining why that line needs the exception. Do not weaken rules, add broad suppressions, or exclude hand-written code to make a check pass; unused disable directives are reported as errors.
- Keep generated files in sync through their generators and never hand-edit them (build bindings, generated schemas, route trees, and migration snapshots stay generator-owned).
- When changing the custom rules in `tooling/oxlint/code-quality.mjs`, run `bun test tooling/oxlint/code-quality.test.mjs` and keep the expected-diagnostic counts in that test honest.

## Custom code-quality rules

These project rules from `tooling/oxlint/code-quality.mjs` are practices, not just diagnostics — write code that satisfies the principle, not only the warning:

- `no-tiny-functions` — inline one-expression local helpers used directly once or twice; keep a name only when it carries a contract.
- `prefer-promise-with-resolvers` — use `Promise.withResolvers()` for externally settled promises when the runtime supports it, instead of capturing resolver parameters in a `new Promise` executor.
- `no-inline-cast-access` — narrow or validate an `unknown` before reading its fields; never `(value as { field: T }).field`.
- `no-deprecated-leftovers` — finish migrating callers off a `@deprecated` API, or document at the declaration why compatibility requires keeping it.
- `prefer-static-imports` — static `import` for known paths; dynamic `import()` only for intentional lazy, optional, or runtime-selected loading.
- `no-local-is-record` — validate the fields you actually need against their schema, or reuse a shared exported guard; a local object-check `isRecord` proves nothing about the fields.
- `prefer-named-return-types` — refer to the concrete named result type from the owning module instead of `ReturnType<typeof fn>` against a concrete function.
- `no-real-timers-in-tests` — in tests, await the event or promise that signals completion, or drive a fake clock; use a real delay only when testing actual platform timing (itself flagged by this rule, so expect to justify it).
- `no-redundant-timer-guard` — clearing an absent timer handle is already a no-op, so call `clearTimeout`/`clearInterval`/`clearImmediate` directly instead of wrapping it in a null/undefined guard whose whole branch does nothing else.
- `prefer-record-for-static-lookups` — a small static set of distinct string keys used only for lookups is a `Record`; use `Map` or `Set` for dynamic membership, non-string keys, mutation, or iteration. Preserve own-key and missing-key behavior when converting.
- `catch {}` when the thrown value is unused, and no focused tests: `test.only` / `it.only` / `describe.only` are errors in test files.

## Comments and documentation in code

- Use TSDoc beside declarations for exported APIs, shared contracts, and non-obvious internal contracts. Explain purpose and relevant ownership/auth assumptions, inputs and outputs, side effects, failures, and retry/idempotency constraints; do not repeat the types or add boilerplate tags. Improve missing documentation in the code you touch instead of creating a Markdown mirror.
- Use short `//` comments immediately above the relevant block when names and control flow cannot explain why it exists: authorization or revocation checks, ordering or atomicity requirements, retry/streaming hazards, migration fallbacks, protocol quirks, bounds and units, or workarounds (with an issue or reference when one exists). Explain the invariant, the reason, or the consequence — never translate the following line into prose.
- For multi-phase logic, a brief comment can orient the reader at a non-obvious transition; do not label every statement, and do not use comments to excuse tangled code — prefer clearer names or a simpler structure first. Keep comments accurate when behavior changes, and remove stale comments and commented-out code you encounter in the touched logic.
- Written documentation (specs, proposals, runbooks, bug assessments) follows the documentation skill, including its no-hard-wrap prose rule.

## Dependencies

- Prefer maintained libraries and existing workspace packages over homegrown infrastructure. Search existing dependencies and the owning domain before adding a custom implementation, and record why reuse does or does not fit.
- Check self-hosting, maintenance, license, versions, auth, and migration implications before adopting a library. Add direct dependencies explicitly; avoid parallel implementations or abstractions that add more maintenance than they remove.

## Tests and verification

- Test observable behavior and meaningful failure/security boundaries, not implementation details, mock call counts, library behavior, or source-text assertions about how code is written. Extend focused coverage for actual regressions; do not add suites simply to increase test count, and preserve useful coverage when consolidating redundant tests.
- Await the event or promise that signals completion, or drive time with a fake clock. Do not commit focused tests or tautologies.
- Distinguish unit, native/engine, deployment-backed, and skipped verification in every report, and state exactly which checks were run. A mocked or offline test is a fast regression check, not integration proof: changes that depend on real services (auth, transport, migrations, host execution) need focused tests against the real boundary, and if prerequisites or permission are missing, report the verification as blocked instead of claiming end-to-end success.
- Docker and Docker Compose are legitimate parts of the workflow (dev services, container packaging), but agent terminals typically have no sudo access and no rootless Docker, so `docker` commands cannot run there at all. This is a capability limit, not a permission to request: never attempt a `docker` or `docker compose` command yourself and never retry with `sudo`. Instead, give the user the exact command to run themselves (or ask them to confirm the containers are already up) and wait until they confirm they ran it. Never assume a container is running because a compose file exists, and report Docker-dependent verification as blocked on the user-run command until they confirm.

## Radium profile

- Bun workspace: `apps/*` (clients) and `packages/*` (backend, Worker, components, shared code). Install with `bun install` at the root. Default implementation location is the owning package's `src/`; keep thin entrypoints (registration exports, HTTP bridges) thin and keep database access together with authorization in the owning domain.
- Shared zod-only contracts go in `packages/contracts` (no runtime or database code). The server lives in `packages/server` and typechecks with `bun run --cwd packages/server typecheck` (plus `packages/contracts`); its tests run against real Postgres/Valkey via the compose services. `@/*` means the owning package's `src/*`, never the repository root.
- Web is TanStack Start: routes live in `apps/web/src/app`, and the router integrates TanStack Router, React Query, and the backend client. Privileged file/command execution belongs in `packages/worker`, not the server; a connected machine's model endpoint and its Worker execution capabilities are separate concerns.
- The Convex backend was removed at cutover (`packages/backend` and `packages/worker-component` are deleted; the one-shot Convex-export importer in `packages/server/src/importer` is offline tooling, not a runtime pattern to copy). `AGENTS.md` remains the place for Radium product boundaries, commands, wiring, and authorization rules that are specific to this repository rather than general practice.
- Lint/format commands for the backend: pass `packages/server packages/contracts` to the root `bun run lint` / `bun run format:check` scripts. Generated outputs (route tree, auth schema, migration snapshots, checked-in bindings) are refreshed only through their generators.

## 1. Remove Convex (T12.1)

- [x] 1.1 Delete `packages/backend` and `packages/worker-component`; remove Convex/AI-elements leftovers from web and worker dependency graphs. Keep the one-shot `convex export` → Postgres importer (`packages/server/src/importer`, `import:convex`) working from an export ZIP; no Convex process runs in dev or packaging
- [x] 1.2 Remove type-only `backend/*` imports in web; remove proxy/env leftovers (`VITE_CONVEX_*`, `/api/backend` remnants) if any remain
- [x] 1.3 Verify: server + contracts + worker typechecks, server tests, web tests pass with no Convex process running

## 2. Packaging (T12.2)

- [x] 2.1 Dockerfile(s) + compose for web, server, Postgres, Valkey, Caddy on one origin
- [x] 2.3 Split the four Compose modes and package all six processes in the all-in-one image
- [x] 2.4 Make the existing importer usable against both release modes and document source preparation and destination commands
- [x] 2.5 Add a read-only detection and explicit apply workflow with backup, bounded source migrations, paginated verification, export, and destination import
- [ ] 2.6 Rehearse the automated workflow with a disposable legacy Convex deployment and fresh Postgres and blob storage
- [ ] 2.2 Verify a clean-machine `docker compose up` quickstart: sign-up, workspace, provider+key, gateway completion, chat turn

## 3. Docs (T12.3)

- [x] 3.1 Rewrite `docs/deprecated/architecture.md`, `docs/deployment.md`, `docs/deprecated/api.md`, Worker/ACP transport docs, `docs/README.md` to describe the shipped system (link specs, don't duplicate them)
- [x] 3.2 Delete or stub any remaining Convex-era docs not already migrated to OpenSpec

## 4. AGENTS.md (T12.4)

- [x] 4.1 Rewrite Commands/setup, Wiring/ownership, Verification, Authorization, and Deployment sections for the new stack; remove every Convex-specific rule; keep product boundaries, interface/motion, and code-clarity sections
- [ ] 4.2 Done when: a clean `docker compose up` quickstart is verified on a fresh machine and `AGENTS.md` names no Convex command or path except the one-shot `import:convex` migration

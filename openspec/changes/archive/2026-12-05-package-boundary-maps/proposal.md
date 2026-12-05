# Per-domain maps and enforced import boundaries

## Why

The immediate, cheap half of the package organization work: agents currently
burn tokens discovering entry points across `packages/server/src/<domain>/`
by following imports in circles. One-page maps per domain plus a lint-enforced
dependency direction give most of the navigation win before any code moves.

## What Changes

- A one-page map per server domain (purpose, entry files, allowed imports, spec link, main test file, what not to read)
- A task→start-folder routing table in AGENTS.md
- Oxlint import restrictions enforcing the domain DAG (platform/workspaces at the bottom; observability/notifications as sinks)
- A measured before/after on three representative tasks (files opened before first correct edit)

## Out of Scope

No code moves; no new packages; no behavior changes. Physical extraction is the extract-*-package changes.

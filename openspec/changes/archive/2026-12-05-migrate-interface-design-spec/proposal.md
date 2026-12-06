# Migrate the interface design spec to OpenSpec

## Why

`docs/Interface_Design.md` is a normative UI spec (RFC 2119 MUSTs) but lives outside the new source of truth. Agents must read 263 lines of prose to build any screen. Converting it to `openspec/specs/interface-design/spec.md` requirements makes it navigable per-atom (layout, tokens, motion, RunState) — after the backend specs land, so the capability list stays coherent.

## What Changes

- Convert Interface_Design.md MUST/SHOULD rules into requirements with scenarios (layout model, harness surface, tokens, motion rules, RunState, primitives)
- Replace the doc with a deprecation stub pointing at the spec; update AGENTS.md interface section pointer (content there stays a summary)
- Keep screenshots/images (if any) linked from the spec or docs/assets

## Out of Scope

No UI code changes; no visual redesign; Interface_Design.md content is preserved in git history.

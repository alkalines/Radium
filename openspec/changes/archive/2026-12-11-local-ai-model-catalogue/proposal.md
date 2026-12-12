# Proposal: Model catalogue in the pull pop-up, custom model in an accordion

## Why

Hipfire is the one backend whose pullable models are a curated registry rather than files the owner finds, yet the pull pop-up offers no way to browse that registry: the owner must already know a registry tag to paste (the previous change could only explain Hipfire's registry-only path in words). The pop-up's first step also forces a preset-or-custom choice between two equal boxes, when the everyday path is "pick something known" and the reference-pasting path (find a GGUF or safetensors repo yourself) is the exception.

## What Changes

- The pull pop-up's first step becomes a Catalogue: the built-in serving presets and, when a Worker reports it, Hipfire's live pullable registry (tag, download size, quant, and whether the preview Worker already has it pulled), searchable by tag, file, or quant and selectable like the presets are today.
- Picking a Hipfire catalogue entry pulls that registry tag with Hipfire as the backend — no variant or context to choose, no reference to type — through the existing signed pull command, to every selected Worker.
- Below the catalogue, the custom-reference path moves into a collapsed-by-default Accordion titled "Custom model": opening it selects the custom path, and the existing reference input, Worker-side resolution, variant/context configuration, and format-support blocking work unchanged inside it.
- Worker reports gain a bounded catalogue list: the Hipfire adapter reads it live from the machine's own `hipfire list -r` (JSON, with a text fallback; draft sidecar tags the registry pulls alongside a base model are not offered as standalone catalogue entries), the manager carries it in snapshots best-effort per engine, and the wire report bounds it like every other list.

## Out of Scope

- Catalogues for other backends (Docker Model Runner's `ai/` tags, the Ollama library): no adapter enumerates those today, and the custom accordion already covers their references.
- Hardcoding Hipfire's registry contents in Radium: the catalogue always comes from the Worker's own Hipfire install (bundled or refreshed registry, as Hipfire itself resolves tags), so it can never drift from what `hipfire pull` would accept on that machine.
- Pull options the registry entry itself leaves open (PLE row choice, draft sidecars, `--force`): a catalogue pull takes Hipfire's registry defaults, exactly like a non-interactive `hipfire pull`.
- Any change to how pulled Hipfire models are listed, loaded, or registered afterwards.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-ai`: the pull pop-up must offer a searchable catalogue (presets plus a Worker's reported Hipfire registry) above a collapsed custom-model accordion, and a catalogue Hipfire entry must pull its registry tag with Hipfire as the backend to every selected Worker.

## Impact

Owner packages: `packages/local-ai` (catalogue types, Hipfire adapter `list -r` parsing, manager snapshot), `packages/contracts` (bounded catalogue report fields), `packages/worker` (report mapping), and `apps/web` (pull pop-up catalogue + accordion). No new tables, jobs, or topics; the stored report shape gains one bounded optional list. Verification: adapter parser tests against stubbed `hipfire list -r` output (JSON and text, binary and Docker modes), manager/report mapping tests, web helper tests for catalogue filtering, and the web build; a real Hipfire registry read stays an owner-hardware check.

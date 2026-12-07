---
name: documentation
description: Write and edit project documentation that explains behavior, choices, expected behavior, and bug assessments, with OpenSpec as the source of truth for behavior. Use whenever the user asks to document anything (specs, proposals, designs, runbooks, READMEs, bug reports or assessments, changelogs, handoffs), whenever behavior changes and docs must follow, and whenever a code change needs its expected behavior written down. Do not use for exhaustive function/API reference generated from code.
---

# Documentation

Documentation explains **what the system does, why it was chosen, what is expected, and what went wrong** — it is not a walkthrough of how the code is written. If a paragraph only narrates implementation ("this function calls that function"), it belongs in code comments or TSDoc beside the declaration, not in prose documentation.

## Where things go

Put each fact in exactly one home and link to it from everywhere else. Duplicating behavior in a second place guarantees the copies drift apart.

| Content | Home |
|---|---|
| Observable behavior, invariants, and guarantees users or other packages can rely on | `openspec/specs/<capability>/spec.md` as Requirements with WHEN/THEN scenarios |
| A planned behavior change, before it is built | `openspec/changes/<name>/` — `proposal.md` (why, what, out of scope), delta specs under `specs/<capability>/spec.md`, `tasks.md` |
| Implementation choices, trade-offs, dependency direction, risks, and how existing behavior is preserved | `design.md` inside the change — never in the spec |
| Operational runbooks, deployment, setup, and how-to-write/operate guides | `docs/` — runbooks and research history only, never new behavior content |
| Bug assessment (observed vs expected, reproduction, root cause, impact) | The issue/PR or change that fixes it, plus a new or corrected scenario in the owning spec when the expected behavior was missing or wrong |
| Function- and API-level contracts | TSDoc beside the declaration in code; link to it instead of restating signatures in Markdown |

If a fact is behavior, `docs/` is the wrong place for it: propose it as an OpenSpec change instead. Preserved historical documents under `docs/deprecated/` are read-only originals — reference them, do not edit them into a second source of truth.

## OpenSpec rules

- Specs state observable behavior only, in present tense, with RFC 2119 keywords (`SHALL`, `MUST`) where the guarantee is hard. Every requirement carries at least one `#### Scenario:` with `WHEN`/`THEN` steps, and scenarios map to existing or planned tests where one exists.
- Implementation choices (libraries, tables, ports, file layout, algorithms) never appear in a spec; they go in the change's `design.md` with the alternatives that were rejected and why.
- A proposal names the owning package(s) and any cross-package seams (ports, jobs, topics), states what is out of scope, and stays focused on one change.
- Pure refactors and pure documentation changes may skip delta specs by setting `skip_specs: true` for the change, with the reason recorded; everything else needs scenarios.
- Workflow for a behavior change: branch per change off the integration branch, write `openspec/changes/<name>/` artifacts, implement task by task, run `openspec validate --all --strict`, then archive so the delta merges into `openspec/specs/`.
- Never present planned behavior as implemented, intended work as verified, or a local test pass as proof about a deployed system. Say which of the three it is.

## Bug assessments

Assess a bug against the expected behavior in the owning spec before describing the fix. A complete assessment states, in this order: the expected behavior (quoting the spec requirement it violates, or stating that no requirement covers it), the observed behavior, a minimal reproduction, the root cause (separating what is confirmed from what is hypothesized), the impact (who is affected, data/security consequences, severity), and the acceptance criteria for the fix — which should land as a corrected or new WHEN/THEN scenario mapped to a regression test.

## Prose formatting: never hard-wrap

Write each paragraph, list item, and table cell as **one single line**, however long it gets, and let the renderer or editor wrap it visually. Breaking a sentence into multiple physical lines at a fixed column makes diffs noisy, creates merge conflicts on every edit, and fights the formatter (`.oxfmtrc.json` sets `proseWrap: "preserve"`, so nothing will unwrap your manual breaks for you).

The only exceptions are content that is not prose: fenced code blocks, tables (one row per line), headings, and verbatim quotations or preserved originals that must keep their original line breaks. Commit messages follow the git-commits skill instead (body wrapped for terminal reading).

## Prose style

Write user-facing and runbook prose plain, short, and example-first, so a reader can act without decoding internal vocabulary first.

- Open every page or document with one or two short sentences saying what the thing is or does. No preamble, no marketing adjectives, no project history unless the history changes a decision the reader must make.
- Show a complete, minimal example before explaining the parts. Put code in a fenced block with its language and title (the file path), and show terminal commands with a `$` prompt followed by their real output, trimmed to what matters.
- Keep sentences and paragraphs short (one to three sentences per paragraph), use plain words and present tense, and prefer concrete nouns over abstractions. Use the second-person imperative for actions the reader performs ("Run…", "Save…", "Set…") and plain factual statements for behavior ("The server stores…", "This controls visibility, not security.").
- Name headings after the reader's task or the thing itself, short and in sentence case (`Locations`, `Formats`, `Options`) — not gerund phrases, process names, or internal component names.
- Link inline, at the point of need, to the owning spec or page instead of restating its content, using descriptive link text ("See [Providers](/providers)" rather than "click here"). A link replaces a paragraph, it does not decorate one.
- Use a list with a bold lead-in for options and variants (`- **Mode:** ...`), and a table only for short enumerations (name/behavior, field/meaning) whose cells stay brief. Split a list that needs long cells into prose sections instead.
- Separate major sections of long guides with `---`. Use a callout only for a warning or a limit that changes what the reader should do, and state limits plainly in the same breath as the feature they limit.
- Keep RFC 2119 keywords (`SHALL`, `MUST`) confined to OpenSpec specs, where they mark hard guarantees. In runbooks and guides, state the same behavior plainly and link to the scenario that guarantees it.

## Writing rules

- Write for the reader who did not write the code: lead with the behavior or decision, then the reasoning, then the evidence, in short sentences as described in the prose style section above.
- Ground every claim in the code, the spec, or a test you actually read. If you did not verify a claim, label it as an assumption or an open question instead of asserting it.
- Keep runbooks aligned with executable config: link to the config file or command rather than copying its values or behavior into prose.
- Use short `//` comments and TSDoc in code for local "why" (see the code-practices skill); `docs/` and specs must not become a Markdown mirror of the source.
- When behavior changes, update the spec in the same change as the code — documentation is part of the task list, not a follow-up.

## Templates

Requirement and scenario (in `openspec/specs/<capability>/spec.md`):

```markdown
### Requirement: <short behavioral guarantee>

<One or two unwrapped lines stating the observable guarantee with SHALL/MUST.>

#### Scenario: <name of the situation>

- **WHEN** <the triggering condition>
- **THEN** <the observable outcome>
```

Bug assessment skeleton:

```markdown
## Bug assessment

- **Expected:** <behavior, citing the spec requirement or stating none exists>
- **Observed:** <what actually happens>
- **Reproduction:** <minimal steps or scenario>
- **Root cause:** <confirmed cause, or hypothesis labelled as such>
- **Impact:** <who/what is affected, severity, data or security consequences>
- **Fix criteria:** <scenario added/corrected in the owning spec and the regression test that proves it>
```

## Radium profile

- Capabilities (one spec per capability under `openspec/specs/`): `platform`, `workspaces`, `e2ee`, `gateway`, `chatroom`, `worker-backend`, `acp`, `telemetry`, `notifications`, `live-layer`. `openspec/config.yaml` carries the project context and per-artifact rules; read it before writing a change.
- The integration branch while the backend rewrite is unmerged is `refactor/openspec-new-backend`; changes live in `openspec/changes/<name>/` and merge into specs on archive.
- `docs/deployment.md` is the operational runbook home (setup, environment, deployment procedure); `docs/deprecated/` holds preserved originals such as the former rewrite plan and gateway/chatroom research — link to them as history, never as current behavior.
- Before finishing documentation work: run `openspec validate --all --strict` when specs or changes changed, re-read the diff to confirm prose is unwrapped single lines, and confirm no behavior was duplicated into `docs/`.

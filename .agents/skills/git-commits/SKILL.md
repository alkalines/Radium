---
name: git-commits
description: Create, amend, squash, or write messages for git commits. Use whenever the user asks to commit changes, you finish work that should be committed, you are asked to write or fix a commit message, or you are about to run git commit / git amend. Every AI-assisted commit created under this skill must carry a Linux Kernel style Assisted-by trailer identifying the agent and the exact model, and the agent must ask the human for its identity when it does not know it.
---

# Git commits

Commits created or materially assisted by an AI agent must disclose that assistance following the **Linux Kernel AI assistant rules**: a trailer naming the agent tool and the exact model that did the work, e.g. `Assisted-by: Claude:claude-3-opus`. The trailer is disclosure, not authorship — the human who commits and reviews the change remains responsible for it, and the trailer never replaces a human `Signed-off-by` where the project uses one.

## The Assisted-by trailer (mandatory)

- Every commit an AI agent authored or materially assisted with MUST end with an `Assisted-by: <Agent>:<model>` trailer in the trailer block, e.g. `Assisted-by: Claude:claude-3-opus`, where the part before the colon is your agent tool and the part after it is your exact model identifier.
- `<Agent>` is the name of the agent tool or harness you are running as (not the company behind the model, and not a persona name a client assigned you for presentation).
- `<model>` is the exact model identifier you are running as, verbatim (for example `claude-3-opus`), not a marketing name, a family name, or a guess.
- If several distinct agents or models materially contributed (for example a squash combining their work), add one `Assisted-by:` trailer per distinct agent+model pair. Do not list tools that only ran a command or were mentioned in passing.
- Never invent, infer, or borrow an identity. Branding, a presentation name, or something the user called you is not evidence of your agent or model identity.

### If you do not know your identity, ask

If you do not reliably know your agent name or your exact model identifier, **stop and ask the human before committing** — for example: "I need to add the AI assistance trailer. Which agent name and exact model identifier should I use for you?" Wait for their answer and use it verbatim. Never fabricate a plausible-looking model name to avoid asking, and never commit without the trailer just because asking is awkward. If the human cannot or will not provide the identity, say so plainly and ask how they want to proceed; do not silently omit the trailer and do not invent one.

## Message shape

- Subject: one line, imperative mood, prefixed with a lowercase type where the project uses one (`feat:`, `fix:`, `refactor:`, `chore:`, `docs:`, `test:`), describing the change itself rather than the process ("add jobs outbox rollback test", not "fix stuff").
- Body: explain *what* changed and *why* it was needed, including constraints or discoveries a reviewer cannot see from the diff (failed alternatives, limits hit, follow-ups deliberately left out). Wrap body lines at about 72 columns — this section is the exception to the unwrapped-prose rule in the documentation skill, because commit bodies are read in terminals and `git log`.
- One logical change per commit. Split unrelated fixes, formatting sweeps, and refactors into separate commits; subject and body must describe everything in the commit and nothing outside it.
- Trailers form their own final block separated from the body by a blank line, one trailer per line (`Assisted-by:`, and human `Signed-off-by:` or `Reviewed-by:` only when the human actually performed that role — never sign off on someone else's behalf):
  
  ```
  feat: add cap enforcement under row locks

  Caps were previously checked without locking, so concurrent creates
  could pass the owned-workspace limit twice. Lock the owner row inside
  the same transaction as the insert and answer PRECONDITION_FAILED.

  Assisted-by: Claude:claude-3-opus
  Signed-off-by: Human Name <human@example.com>
  ```

- When amending or squashing AI-assisted work, preserve or correct the trailers to reflect who actually did the final work: keep an existing accurate `Assisted-by:`, replace an inaccurate one only with the verified identity (ask the human if unsure), and collapse duplicates after a squash.

## Before committing

- Show or confirm the exact commit (subject, body, trailers, and file list) when the user asked you to commit; never commit, push, open a merge request, or publish without explicit authorization.
- Stage only the files that belong to the logical change — no stray formatting, generated files, or in-progress code swept in by `git add -A` without checking `git status` and the diff first.
- Verify with `git log -1 --format=full` (or `git show --stat`) that the trailer block landed intact and that no `Co-authored-by` or AI-attribution line elsewhere contradicts it.

## Radium profile

- Stay on the current branch unless the user explicitly requests creating or switching branches. A commit request alone does not authorize either action. Never commit directly to `dev`; if asked to commit there, ask which branch to use. Pull requests target `dev`.
- Prefer one commit per completed task-group of the change, so history reads as proposal → implementation → verification and each commit can be reverted independently.
- Do not commit focused tests (`test.only`), debugging leftovers, or generated files that a generator normally refreshes (see the code-practices skill for which files are generated).

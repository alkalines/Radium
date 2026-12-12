# Chatroom spec delta

## MODIFIED Requirements

### Requirement: Titles never store plaintext prompts

Title generation SHALL run in-process from the first turn's in-memory plaintext (or regenerate input) and store only the sealed title; no job/outbox row may carry the prompt. When a decisions title model is configured and routable, the title SHALL come from extracted `title`/`emoji` fields sanitized as today, falling back to the LLM path on any extraction failure. Both paths SHALL use the chat-attributed capture context, under the same telemetry flags and privacy filtering as the turn itself.

#### Scenario: Title appears sealed

- **WHEN** the first turn completes and the title model answers
- **THEN** other readers open the sealed title and no plaintext prompt exists in Postgres or Valkey chat storage

#### Scenario: Decisions title path produces the sealed title

- **WHEN** a decisions title model is configured and routable, and the first turn completes
- **THEN** the sealed title comes from the extracted fields (sanitized to the same rules; a null value uses the answer's `guess` when present)

#### Scenario: Title generation is captured like the turn

- **WHEN** workspace capture is enabled and a first turn (or regenerate) generates a title by either path
- **THEN** a telemetry request is captured with the same chat attribution and record flags as the turn's own generation, and read visibility follows the chat-visibility predicate exactly as for turn captures

#### Scenario: Extraction failure falls back to the LLM title

- **WHEN** the configured decisions model refuses, returns null title and emoji values, or is unreachable
- **THEN** the LLM title path generates the title as before, with no configured decisions model the behavior is exactly the pre-change LLM path, and neither path surfaces provider errors (which can echo the prompt) to readers

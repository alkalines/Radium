# Chatroom spec delta

## MODIFIED Requirements

### Requirement: Titles never store plaintext prompts

Title generation SHALL run in-process from the first turn's in-memory plaintext (or the explicit regenerate input) and store only the sealed title; no job/outbox row may carry the prompt. When a decisions title model is configured and routable, the title SHALL instead come from extracted `title`/`emoji` text fields sanitized by the existing sanitizer, and any extraction failure SHALL fall back to the LLM title path.

#### Scenario: Title appears sealed

- **WHEN** the first turn completes and the title model answers
- **THEN** other readers open the sealed title and no plaintext prompt exists in Postgres or Valkey

#### Scenario: Decisions title path produces the sealed title

- **WHEN** a decisions title model is configured and routable, and the first turn completes
- **THEN** the sealed title comes from the extracted fields (sanitized to the same length/content rules; a null value uses the answer's `guess` when present), and the prompt exists only in memory during generation

#### Scenario: Extraction failure falls back to the LLM title

- **WHEN** the configured decisions model refuses, returns null title and emoji values, or is unreachable
- **THEN** the LLM title path generates the title as before, with no configured decisions model the behavior is exactly the pre-change LLM path, and neither path surfaces provider errors (which can echo the prompt) to readers

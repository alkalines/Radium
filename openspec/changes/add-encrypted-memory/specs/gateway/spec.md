# Spec Delta

## ADDED Requirements

### Requirement: Memory inference is restricted to authorized destinations

Dedicated memory and embedding calls SHALL use only the explicitly permitted effective model, provider and endpoint for the individual and workspace. Default to local only, deny unapproved retries, redirects and fallback, and allow no tools or execution grants. Ordinary API requests neither receive nor contribute memory.

#### Scenario: Endpoint replaced beneath an unchanged model name

- **WHEN** an owner redirects a member’s selected model to a different machine or a paid provider
- **THEN** no private input reaches the substitute before renewed authorization; the member sees processing paused

#### Scenario: No provider

- **WHEN** no authorized endpoint can serve embeddings
- **THEN** manual memory and keyword recall still work without network inference or a new service

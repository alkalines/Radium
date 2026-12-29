# Spec Delta

## ADDED Requirements

### Requirement: Dedicated processing never records bodies

Memory processing SHALL report operational timing, attempt status, model, usage and estimated costs without input, output, query, embedding, evidence, secret or raw error content in capture, exports or logs, even with recording enabled. Chat turns retain current audience restrictions and SHALL omit supplemental private memory blocks and search payloads from capture.

#### Scenario: Owner enables all recording

- **WHEN** a member recalls a private note, searches history and embeds a record
- **THEN** neither processing payloads nor private context appear in owner reads, traces or exports and usage is not double counted

# Spec Delta

## ADDED Requirements

### Requirement: Quiet chat replies stay connected

A chat reply SHALL keep both the sender and resumed readers connected across a ten-second connection idle limit while work continues, without adding visible or saved content.

#### Scenario: Dashboard processing outlasts the idle limit

- **WHEN** a dashboard reply pauses for forty seconds before its final result and the connection drops after ten seconds without traffic
- **THEN** the sender receives the final result once, with the same dashboard information as the saved reply

#### Scenario: A reader joins during a quiet period

- **WHEN** a second Tab resumes the reply during that pause and the sender leaves
- **THEN** the second Tab receives the replay and final result without a gap or duplicate content

# Chatroom spec delta

## ADDED Requirements

### Requirement: Harness connectors work without a Worker

The Harness SHALL offer a default-on selectable Radium tool set to owners and members on tool-capable turns. Its virtual Bash command and Code Mode functions SHALL discover and run the same live Playground connectors within the caller's workspace without executing shell code or requiring a Worker.

#### Scenario: Member uses a connector

- **WHEN** a member runs `radium list` then calls Decisions or Embeddings by virtual command or enabled Code Mode
- **THEN** discovery lists only routable models by operation and either path returns the connector result without credentials

#### Scenario: Tool selection applies to both paths

- **WHEN** the turn disables Radium tools
- **THEN** neither the virtual command nor the Code Mode functions are offered

#### Scenario: Unauthorized or unsupported invocation

- **WHEN** access has been revoked or a call specifies another workspace, shell syntax outside arguments, or a planned connector
- **THEN** the call fails before any upstream or host execution

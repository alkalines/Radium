## ADDED Requirements

### Requirement: Local development service startup

Development startup SHALL use the caller's Docker access by default and request sudo only for permission denial on the local Linux system Docker socket.

#### Scenario: Docker is accessible

- **WHEN** the developer can reach the selected daemon
- **THEN** `bun run dev:services` starts services without sudo

#### Scenario: System socket denies access

- **WHEN** Docker reports permission denied connecting to the Linux system socket
- **THEN** startup uses sudo for that socket and retains configured development ports

#### Scenario: Other failures stop startup

- **WHEN** another endpoint denies access, the daemon is unavailable or Compose fails
- **THEN** `bun run dev` reports the failure without a privileged retry and stops before migrations

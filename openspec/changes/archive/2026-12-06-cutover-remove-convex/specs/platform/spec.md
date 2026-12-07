## ADDED Requirements

### Requirement: Self-hosted deployment modes are independently selectable

Radium SHALL offer infrastructure-only development, a full locally built development stack, a multi-service release from published images, and a single-image release.

#### Scenario: A developer starts infrastructure only

- **WHEN** a developer starts the infrastructure-only configuration
- **THEN** Postgres, Valkey, and RustFS start without application builds or application services

#### Scenario: A developer builds and runs the full stack

- **WHEN** a developer starts the full development configuration with builds enabled
- **THEN** the server and web images are built from the checkout and served through one local origin

#### Scenario: An operator starts a release

- **WHEN** an operator starts either release configuration
- **THEN** it uses published images without a local application build, and the single-image configuration runs Postgres, Valkey, RustFS, the reverse proxy, the server, and the web app in one container

### Requirement: Offline cutover targets deployed storage

Both release modes SHALL support loading a prepared Convex export into the database and blob storage used by the new deployment before the application starts.

#### Scenario: An operator imports a prepared export

- **WHEN** an operator imports a Convex export with stored files into a fresh release deployment
- **THEN** the operator can start that deployment and open the imported records and attachments from its configured storage

### Requirement: An authorized operator can automate a legacy cutover

Radium SHALL provide an operator-invoked cutover that identifies a configured legacy Radium deployment before making writes, saves a source backup, completes applicable source migrations and full ownership verification, and imports the verified export into the chosen destination.

#### Scenario: Check mode detects a source without writes

- **WHEN** the operator checks for a legacy source
- **THEN** no source or destination is modified, and absent configuration is distinguished from an unreachable, incompatible, or frozen source

#### Scenario: Cutover stops at a failed source gate

- **WHEN** a source migration fails or times out, any verification page reports an issue, or the final export contains nonempty unmapped tables
- **THEN** the cutover stops before loading the destination and retains the source backup if one was made

#### Scenario: A verified source is migrated

- **WHEN** the operator explicitly applies cutover to a verified legacy source and a stopped, fresh destination
- **THEN** the cutover preserves a pre-mutation backup, waits for applicable source migrations, exports stored files with the data, runs the existing importer, and leaves the destination application stopped for review

# Spec Delta

## ADDED Requirements

### Requirement: Custom packages belong to their authorized audience

People SHALL be able to create, duplicate, edit, synchronize and use encrypted personal, workspace and Project skills without memory recall, learning, an inference provider or a Worker. Only authorized editors can revise. Only managers can change audience, publish or delete. Names, paths, instructions, evidence and resources remain sealed at rest. Publication creates a separately confirmed copy without private evidence.

#### Scenario: No Worker and no learning

- **WHEN** a member creates a private skill from scratch, activates it and opens Skills on a second authorized device with memory off
- **THEN** the same version is available to that member, but another member and the workspace owner cannot inspect its name, files or history

#### Scenario: Share selected knowledge

- **WHEN** the creator previews a copy for a wider audience
- **THEN** all included files are visible for review, no source conversation or private history is published, and activation at the destination needs separate confirmation

### Requirement: Packages round-trip safely as multiple files

Directory and ZIP imports and explicit exports SHALL support a validated SKILL.md plus relative references, templates, text or code examples, structured data, supported images and inert scripts. Reject escapes, links, ambiguous paths, unsupported binaries, nested archives and excessive file counts or expanded sizes. Preview never executes content. Imports and duplicates start as drafts without inherited permissions.

#### Scenario: Import a release checklist

- **WHEN** a user imports and exports a package with references, an image, a template and a script
- **THEN** permitted relative paths and contents survive the round trip without credentials, approvals or execution

#### Scenario: Invalid package

- **WHEN** an import includes a traversal path, symlink, duplicate normalized name or excessive expansion
- **THEN** it fails without partially replacing an installed package or exposing another file

### Requirement: Revisions are complete and reversible

A user SHALL explicitly activate an exact complete revision. Interrupted uploads, stale edits and drafts cannot change the active version. Disable hides without removal; archive removes from ordinary discovery; restore and rollback require confirmation. Permanent deletion requires an authorized human and removes revisions, unreferenced resources, search data and pending actions, not independent copies or existing replies.

#### Scenario: Resume interrupted resource upload

- **WHEN** an editor disconnects halfway through replacing a package and another device publishes a newer revision
- **THEN** no partial files become active and resuming the older edit requires reconciliation

#### Scenario: Delete across devices

- **WHEN** a manager permanently deletes an archived package while another device holds its old revision
- **THEN** stale edits cannot revive it, outstanding approvals fail, subsequent turns exclude its loaded instructions and the other device purges its copy on reconnect

### Requirement: Custom discovery has a context budget

Only eligible custom descriptions SHALL compete for a configurable budget. Favor pins, relevant tasks, Project, environment, confirmed usefulness and recency. Preserve existing system and Worker availability. Overflow remains searchable through virtual Bash and Code Mode without new standalone tools. Never treat loading as proof of successful use.

#### Scenario: Hundreds of skills and too many pins

- **WHEN** the catalog exceeds its budget even without semantic search
- **THEN** the bounded shortlist favors pins and keyword matches, warns of pin overflow and allows authorized search for omitted skills without loading their bodies

### Requirement: Resource access and execution are separate

Custom loads SHALL recheck current audience, selection, workspace disable and exact version. Read only a requested bounded resource from that package. Script execution requires fresh single-use approval for the exact bytes, revision, arguments, environment, Worker, directory, host or sandbox and expiry through the normal Worker Bash path. No reading, approval of content or publication grants execution.

#### Scenario: Approval becomes stale

- **WHEN** a script, argument, target, active revision or authorization changes, approval expires or a request is replayed
- **THEN** no script runs under the old approval, including on a host substituted for a sandbox

#### Scenario: No Worker selected

- **WHEN** an authorized reader opens a script without an approved execution target
- **THEN** it is readable or downloadable but neither server nor client executes it

#### Scenario: Access changes after listing

- **WHEN** the device locks, the workspace disables a listed custom skill or the audience changes before a read
- **THEN** the read fails without substituting another version or same-name skill, and withdrawn instructions disappear from future context

## MODIFIED Requirements

### Requirement: Skills are discovered from system, user, and project scopes

The system SHALL resolve names in this order: selected Worker project directory, Worker user's home skills directory, bundled system skills, then authorized active custom packages. The first scope with a given name wins. Only workspace owners with a selected Worker may discover Worker skills. Members see only system and eligible custom skills. A workspace may disable the custom source without enumerating private packages.

#### Scenario: Project skill shadows a user skill

- **WHEN** the Worker user home and the project directory both contain a skill named `pdf`
- **THEN** the catalog lists the project `pdf` once and loading `pdf` returns the project body

#### Scenario: Member turn has no Worker skills

- **WHEN** a non-owner member starts a chat with no Worker tools and no active custom skills
- **THEN** the catalog contains only built-in system skills and no Worker path is contacted

### Requirement: The catalog uses progressive disclosure

At turn start the catalog SHALL list only selected skill names, descriptions and scopes. Keep a stable order for unchanged eligible inputs, ranking and catalog revision. Only an explicit load returns instructions. Resource listings contain relative paths, not bytes. Custom packages never expose host directories.

#### Scenario: Body is absent until loaded

- **WHEN** a turn starts with three available skills and the model loads none
- **THEN** no skill body appears in the model's context in any step of the turn

#### Scenario: Load returns body, directory, and resources

- **WHEN** the model loads a file-backed Worker or system skill by name
- **THEN** the tool result contains the frontmatter-stripped body, the skill directory, and the enumerated relative paths of its `scripts/`, `references/`, and `assets/` resources without their contents

#### Scenario: Custom reference is loaded separately

- **WHEN** a member loads a custom checklist and then requests one reference
- **THEN** the initial result contains instructions and allowed paths only; the second returns just the selected resource from the listed version

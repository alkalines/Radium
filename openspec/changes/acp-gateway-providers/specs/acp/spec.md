# ACP spec delta

## ADDED Requirements

### Requirement: A Gateway profile can be established by provider redirect over ACP

When a reported agent advertises the ACP providers capability with a Gateway-served protocol (`openai`, `anthropic`), a Gateway-enabled definition SHALL offer its Gateway profile without env rows, as `<Name> · Gateway` under the existing access rules. On spawn the Worker SHALL configure that provider to the protocol's Gateway base URL with the Worker key in its `Authorization` header, before the first session; headers MUST NOT be logged, stored, or placed in the agent's environment.

#### Scenario: Codex session runs through the Gateway by redirect

- **WHEN** an owner starts a Gateway-profile session for a definition whose Worker reports a providers-capable agent supporting `openai`
- **THEN** the Worker sets that provider to the Gateway Responses base URL with the Worker key as a header before creating the session, the agent's model calls arrive at the Gateway under the Worker's key, and no Gateway secret appears in the agent process environment

#### Scenario: Unsupported protocol is not offered

- **WHEN** a reported agent advertises providers but supports only protocol types the Gateway does not serve
- **THEN** no redirect Gateway entry is offered for it (env-template definitions still work exactly as before)

#### Scenario: Redirect failure never falls back to the native provider

- **WHEN** `providers/set` fails, the agent rejects the configuration, no listed provider supports a Gateway protocol, or a required provider supports no Gateway protocol
- **THEN** the spawn fails with a fixed explicit reason shown in the session state, and the agent makes no model calls under its native credentials for that session

#### Scenario: Sandboxed redirect keeps the key out of the environment

- **WHEN** a Gateway-profile session runs on the sandbox backend for a providers-capable agent without Gateway env rows
- **THEN** the provider is configured over the in-sandbox ACP connection with the Worker key in its headers, the key never appears in the sandbox environment or launch arguments, and the Gateway host is reachable under the sandbox network policy; an env-template Gateway sandbox session still fails with the fixed credential-binding reason when no binding is declared

### Requirement: Agents without the providers capability keep the env-template profile

An agent that does not advertise the providers capability, or a definition with Gateway env rows, SHALL use the existing environment-template Gateway profile unchanged: placeholders expanded on the Worker, the same availability rules, and the same stored-signature verification. Availability probing SHALL NOT call `providers/set` with a real Gateway key; a probe may at most list providers. The current ACP protocol negotiation is unchanged by this requirement.

#### Scenario: Env-template agent unaffected

- **WHEN** a Gateway-profile session starts for an agent without the providers capability
- **THEN** its environment is expanded from the definition's Gateway env exactly as before, and its stored signature still verifies

#### Scenario: Probing does not configure the real Gateway

- **WHEN** the Worker probes a providers-capable agent for availability
- **THEN** no `providers/set` carrying the Gateway key is sent during the probe, and the agent is not redirected to the Gateway by probing alone

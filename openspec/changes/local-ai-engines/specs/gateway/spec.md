# Gateway — Delta

## ADDED Requirements

### Requirement: A reported local model becomes a provider only by owner registration

A model reported from a Worker SHALL become routable only when the workspace owner explicitly registers the reported endpoint as a Gateway provider through the existing provider path, using the upstream id the engine reported. Registration MUST NOT happen automatically on pull or report.

#### Scenario: Pulling a model does not register it

- **WHEN** a model finishes pulling on a Worker
- **THEN** it is absent from `/v1/models` and `gateway.models.available` until the owner registers the local provider

#### Scenario: Registered local provider follows the routable set

- **WHEN** the owner tombstones or disables a registered local provider
- **THEN** its models disappear from the model lists and completions to them fail as unroutable, like any provider

### Requirement: Local offers register their effective context, not the model's maximum

A provider registered from a local engine SHALL record the profile's effective served context length for that offer. If the profile's context later changes, the offer SHALL be reported as drifted until re-registered or updated, and a model whose trained maximum exceeds the served context MUST NOT be advertised at the trained maximum.

#### Scenario: 8k profile does not advertise 128k

- **WHEN** a model trained for 128k is loaded with an 8k profile and registered from its Worker
- **THEN** the Gateway offer carries 8k, and raising the profile to 32k shows as drift until the offer is updated

### Requirement: The same local model on many Workers distributes by existing routing, residency-aware

When several registered local providers offer the same catalogue model, selection SHALL use the existing routing machinery unchanged, with one addition: within an equal tier, offers whose Worker reports the model loaded SHALL be preferred over unloaded ones. Local signals MUST NOT override an explicit provider pin.

#### Scenario: Loaded Worker wins over cold Worker

- **WHEN** two Workers offer the same model, one reports it loaded and one unloaded, with equal routing priority
- **THEN** the request goes to the loaded Worker without waiting for a cold load on the other

#### Scenario: Distribution spreads across loaded Workers

- **WHEN** three Workers report the same model loaded under round-robin
- **THEN** successive requests rotate across them by the existing strategy, and a Worker whose endpoint dies cools down while the others keep serving

### Requirement: Local models carry explicit zero pricing

Models of a provider registered from a Worker-local engine SHALL be recorded with explicit zero rates, so usage recording still writes exactly one usage row per completion with zero cost rather than inheriting another provider's quote or failing for a missing price. Local usage records remain operational estimates (here, zero), never prepaid charges.

#### Scenario: Local completion records one zero-cost usage row

- **WHEN** a completion runs against a registered local model in JSON mode and another in SSE mode
- **THEN** each inserts exactly one usage row priced zero, and no upstream billing path is contacted

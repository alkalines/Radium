# Gateway spec delta

## ADDED Requirements

### Requirement: The Gateway serves an embeddings surface

`POST /api/openai/v1/embeddings` SHALL accept a Gateway-key request with a model slug, `input` as a string or string array, and optional `dimensions`, `encoding_format`, and `user`, answering one vector per input in request order with token usage. Errors SHALL use the OpenAI envelope with the completions status mapping, and input count and size SHALL be bounded explicitly with 400 beyond the bound.

#### Scenario: Batch embeddings return in order with usage

- **WHEN** a client embeds three strings in one request against a fake upstream
- **THEN** the response carries three vectors at indexes 0, 1, 2 in order, usage prompt tokens equal the upstream-reported input tokens, and exactly one usage row is recorded

#### Scenario: Base64 encoding is honored

- **WHEN** a client requests `encoding_format: "base64"`
- **THEN** each vector is encoded as base64 floats and decodes to the same values the float form would carry

#### Scenario: Dimensions are honored or refused

- **WHEN** a client requests `dimensions` the routed offers do not support
- **THEN** the call fails over across offers like a completion and, if none support it, answers an explicit capability 400 without returning wrong-size vectors as if they matched

### Requirement: Model type separates completions from embeddings

A catalogue model of type `embedding` SHALL be routable only through the embeddings surface, and a model of type `chat` only through the completion surfaces; the wrong operation for a model's type SHALL be refused with an explicit 400 before any upstream call. Chat model listings SHALL exclude embedding models, and catalogue import SHALL classify embedding models as type `embedding` by default while keeping the type editable before submission.

#### Scenario: Wrong surface for the type is refused

- **WHEN** a client calls `/embeddings` with a chat model slug, or `/chat/completions` with an embedding model slug
- **THEN** the Gateway answers 400 naming the mismatch and contacts no upstream

#### Scenario: Imported embedding model lands as embedding type

- **WHEN** an owner imports a provider whose catalogue includes an embedding model
- **THEN** the mapped global model defaults to type `embedding`, appears in no chat listing, and is servable through `/embeddings` once the provider has a credential

### Requirement: Embedding usage is recorded by kind, priced on input

Each committed embeddings call SHALL record exactly one usage row distinguished from completions (kind `embedding`), with prompt tokens from the upstream-reported input tokens, zero completion tokens, and cost estimated from the offer's input rate. Usage records remain operational estimates, never prepaid charges, and failed attempts record no row, matching completion settlement.

#### Scenario: Embedding call settles once at the input rate

- **WHEN** an embeddings call succeeds after one offer fails over
- **THEN** exactly one `embedding`-kind row exists for the winning offer with the estimated input-token cost, and the failed attempt left no row

#### Scenario: Opted-in capture stores full embedding inputs and vectors

- **WHEN** capture is enabled for the key's workspace with input and output recording on, and an embeddings call succeeds over HTTP
- **THEN** the captured request holds the full sealed inputs and the complete served vectors in the requested encoding (no truncation), the row reads as kind `embedding` in Gateway Logs and Activity, and with either record flag off the corresponding side is stored as fingerprints/metadata only

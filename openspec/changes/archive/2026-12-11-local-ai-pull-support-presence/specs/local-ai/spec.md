# Spec Delta

## ADDED Requirements

### Requirement: The pull pop-up names which backends can serve the chosen variant

When a custom pull has a resolved variant whose format is known, the pop-up SHALL name, from the format lists the preview Worker reports per engine, which backends can serve that format and which cannot — on the variant choices and on the backend choices — and SHALL NOT claim a verdict for a backend whose format list is unreported or for a variant whose format is unknown.

#### Scenario: A GGUF variant names its serving backends

- **WHEN** the owner resolves a Hugging Face reference whose chosen variant is a GGUF file and the preview Worker reports Docker Model Runner and Ollama serving `gguf` while Hipfire and vLLM (Docker) do not
- **THEN** the variant row names Docker Model Runner and Ollama as serving it, and the backend choices mark Hipfire and vLLM (Docker) as not serving GGUF

#### Scenario: Hipfire's registry-only path is explained in words

- **WHEN** the owner chooses Hipfire for a pull whose variant format is `gguf` or a safetensors format
- **THEN** the pop-up explains that Hipfire does not convert GGUF or safetensors weights into its own shape and pulls only models from its own registry, and names a backend that can serve the variant instead

#### Scenario: Unknown format claims nothing

- **WHEN** the resolved reference carries no format evidence (for example a bare engine tag)
- **THEN** the pop-up shows no serving or not-serving verdict for any backend and the pull proceeds on the Worker's own checks

### Requirement: A proven-incompatible backend and variant pairing cannot queue a pull

When the preview Worker's report (or a selected Worker's preflight verdict) proves the chosen backend cannot serve the chosen variant's known format, the pop-up SHALL block continuing past Configure and block the Pull action with that reason named, and SHALL NOT offer "Pull anyway" for it; an unknown format or an unreported format list SHALL NOT block.

#### Scenario: GGUF paired with Hipfire is refused before anything downloads

- **WHEN** the owner chooses Hipfire and a GGUF variant on a Worker whose report proves Hipfire serves only its own format
- **THEN** the pop-up names Hipfire as unable to serve GGUF, disables continuing and pulling with that reason, and no pull command is queued

#### Scenario: Pull anyway never overrides a format refusal

- **WHEN** a preflight verdict names serving backends that exclude the chosen backend for the variant's known format
- **THEN** "Pull anyway" is not offered for that pairing, while hard insufficiencies that a pull could still survive (memory, disk, a missing engine) keep their existing confirmation

#### Scenario: The default backend prefers one that serves the format

- **WHEN** the owner has not chosen a backend and the resolved variant's format is known
- **THEN** the default backend is an available backend that serves that format when one exists, falling back to the previous preference (Docker Model Runner first, then any available backend) only when none is proven to serve it

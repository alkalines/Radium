# Spec Delta

## Purpose

Bounded inference and indexing can resume on an authorized device without transferring archive keys or repeating committed work.

## ADDED Requirements

### Requirement: Work survives loss of an executor

A job SHALL preserve committed batches and allow one eligible claimant per preparation or review stage. Expired claims cannot write. Running inference has independent ownership. No new private batch starts without an unlocked authorized client. A completed batch and its progress advance together once.

#### Scenario: Crash before submission

- **WHEN** a browser loses power while preparing batch three and another device takes over after expiry
- **THEN** the new device starts at batch three, batches one and two survive and the original device cannot commit stale work

#### Scenario: Lock or close during inference

- **WHEN** the browser locks, logs out or closes after acceptance and all devices are offline
- **THEN** local plaintext is cleared, the bounded accepted request alone may finish and leave a sealed result for later authorized review; no second request starts on claim expiry

#### Scenario: Disconnect during review

- **WHEN** the reviewer disconnects before commit and another device resumes
- **THEN** it reviews the same unexpired sealed result without repeating inference; an expired result is discarded and eligible work is prepared anew

#### Scenario: Lost acknowledgement and restart

- **WHEN** a network switch loses the commit response and temporary coordination state is lost
- **THEN** reconnecting tabs observe one committed result and one advanced checkpoint, never skipped or repeated records

### Requirement: Attempts preserve their original configuration

Each attempt SHALL retain its original model, resolved provider and target, purpose, output contract, source versions, recipient epoch and policy revisions without credentials. A preference change preserves committed records, invalidates unsubmitted work and resolves pending and retry work anew. Already submitted compatible outputs retain their original attribution unless cancelled.

#### Scenario: Switch from A to B while disconnected

- **WHEN** A is processing batch three, the user selects B on a phone, and A finishes
- **THEN** the phone can accept compatible A output once, marked A, and batch four uses B; the old desktop cannot submit its stale preparation

#### Scenario: Switch while preparing or waiting for retry

- **WHEN** a pending, claimed or failed batch was planned for a removed model
- **THEN** it uses the latest authorized selection on the next preparation or visibly waits for a model, never silently restoring the old destination

#### Scenario: Switch at review or commit

- **WHEN** the selection changes between review and commit
- **THEN** current authorization and compatibility are rechecked at commit; preference alone does not invalidate compatible knowledge, but changed evidence, output contract or obsolete keys block stale writes and require fresh preparation or reconciliation

### Requirement: Security changes override prior consent

Processing SHALL recheck current access, model destination consent, cancellation, source validity, recipient and policy at submission, dispatch, result delivery and commit. Revocation stops affected work, attempts cancellation, rejects late output and prevents retries. Partial results never become knowledge.

#### Scenario: Stale consent after reconnect

- **WHEN** a laptop submits a cloud request after another device disabled external processing
- **THEN** the request is refused before upstream transmission and the laptop refreshes policy

#### Scenario: Revocation during a live call

- **WHEN** a Worker is revoked, the user cancels running work, a source disappears or the processing permission is withdrawn
- **THEN** affected results are discarded even if cancellation arrives too late; completed unrelated work survives

### Requirement: Retries are bounded and explicit

Users SHALL see separate waiting, running, review, interrupted, failed and cancelled states. Processing respects concurrency, time, input and retry budgets. Ambiguous paid attempts MUST NOT replay without provider deduplication or informed authorization. Permanent failures stop; unavailable processors never force a paid fallback.

#### Scenario: Unknown provider outcome

- **WHEN** the backend restarts after dispatch but before recording a response
- **THEN** the attempt is visibly interrupted, not marked successful, and a possible second charge requires safe deduplication or consent

#### Scenario: Local execution interrupted

- **WHEN** the selected machine disappears halfway through a response
- **THEN** no partial output is saved, the batch waits or retries within budget only after the previous execution is inactive, and completed batches remain committed

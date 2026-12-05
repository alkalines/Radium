## 1. Design

- [ ] 1.1 Write the actor/grant model design (who is an instance admin, how membership is stored, how revocation propagates)
- [ ] 1.2 Write the privacy threat model: explicit list of things admin surfaces must never expose, mapped to existing specs (workspaces, chatroom, telemetry)
- [ ] 1.3 Inventory surfaces (users, workspaces, jobs, storage, health) with read/action columns and audit requirements per action
- [ ] 1.4 Draft capability spec delta(s) under specs/ for review; split implementation into follow-up changes (admin procedures, admin UI) with their own tasks

## 2. Verification of the design

- [ ] 2.1 Review against specs/platform, specs/workspaces, specs/telemetry privacy requirements; adjust until no surface contradicts them
- [ ] 2.2 Record open questions and rejected options in design.md

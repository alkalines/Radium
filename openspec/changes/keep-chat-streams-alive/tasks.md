# Tasks

## 1. Chatroom transport

- [x] 1.1 Keep quiet POST and resumed GET streams active with per-reader comments. Test repeated quiet intervals, intact event framing, backpressure, cancellation, errors and completion with a controlled clock.

## 2. Server integration

- [x] 2.1 Exercise a delayed dashboard result through an idle-limited HTTP connection before and after the fix. Check that both readers receive the final draft once and that closing the sender leaves a resumed reader and saved history intact.
- [x] 2.2 Run the chat and dashboard turn tests in packages/server and verify completed resumes still return 204. Run scoped lint, formatting and openspec validate --all --strict.

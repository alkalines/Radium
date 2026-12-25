# Proposal

## Why

Mermaid diagrams are hard to read in chats. Sequence, Gantt, pie, timeline and quadrant diagrams collapse to 300 px, small flowcharts sit in a corner of their card, and very large ones open on an arbitrary part. The fullscreen view has no zoom at all.

## What Changes

- Diagrams of every type open fitted to their card, within limits that keep labels readable.
- The inline and fullscreen views share the same zoom controls, and both support pinch, keyboard zoom and dragging. The plain mouse wheel zooms in fullscreen only, so it still scrolls the chat.

## Capabilities

### Modified Capabilities

- `interface-design`: how diagrams are sized, zoomed and moved.

## Impact

`apps/web/src/components/mermaid-diagram.tsx`, used by Markdown replies and the telemetry request tree. No new dependency.

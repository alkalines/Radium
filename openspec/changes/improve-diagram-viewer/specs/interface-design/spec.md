# Interface Design spec delta

## ADDED Requirements

### Requirement: Diagrams open readable and fitted

A diagram of any type SHALL open centered and scaled to its frame, between 80 and 150 percent of its natural size. One that does not fit at 80 percent SHALL scroll and open on its first node. Resizing the frame SHALL fit the diagram again until the reader changes the zoom.

#### Scenario: Diagram smaller than the card

- **WHEN** a diagram's natural size is smaller than its card
- **THEN** it is enlarged up to 150 percent to fill the card, and centered in what remains

#### Scenario: Very large diagram

- **WHEN** fitting a diagram would shrink it below 80 percent
- **THEN** it opens at 80 percent on its first node, and the reader can zoom out until all of it shows

### Requirement: Diagrams move by dragging

In fullscreen any diagram SHALL move freely in every direction, also one that fits. Inline only a diagram larger than its card moves. The grab cursor SHALL show only where dragging moves the diagram.

#### Scenario: Dragging a fullscreen diagram that fits

- **WHEN** the reader drags a fullscreen diagram that is smaller than the window
- **THEN** it follows the pointer in both directions, part of it stays in view, and the fit control centers it again

### Requirement: Diagrams zoom in both views

The inline and fullscreen views SHALL each offer zoom out, fit and zoom in controls, pinch zoom, and the +, - and 0 keys. Pointer zoom SHALL keep the point under the pointer in place. In fullscreen the mouse wheel SHALL zoom; inline it SHALL scroll the page unless Ctrl or Cmd is held.

#### Scenario: Wheel in fullscreen

- **WHEN** the reader turns the mouse wheel over a fullscreen diagram
- **THEN** it zooms around the pointer

#### Scenario: Pinch on a phone

- **WHEN** the reader pinches a diagram, inline or in fullscreen
- **THEN** the diagram zooms around the fingers and the page does not

#### Scenario: Dragging over a clickable node

- **WHEN** the reader drags the diagram starting on a clickable node
- **THEN** the diagram moves and the node does not open

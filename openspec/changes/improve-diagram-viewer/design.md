# Design

## Decisions

Size every diagram from its `viewBox`. Only flowcharts carried a pixel size; the other types use `width="100%"`, which has nothing to resolve against in a shrink-to-fit frame and falls back to the browser's 300 px.

Limit fitting to 80 to 150 percent. Shrinking a very large diagram until it fits makes its labels unreadable, so it opens on its first node instead and scrolls. The reader can still zoom out until all of it shows.

Zoom by resizing the diagram inside a native scroll container rather than with a CSS transform. Scrollbars, one-finger scrolling and keyboard scrolling keep working. A pan and zoom library was not added because it would replace that scrolling with its own.

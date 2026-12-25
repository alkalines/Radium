import { mermaid } from "@streamdown/mermaid";
import {
  CopyIcon,
  DownloadIcon,
  Maximize2Icon,
  MinusIcon,
  PlusIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import {
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** Mermaid renders flowchart node groups with ids like `mermaid-123-flowchart-n4-7`. */
const FLOWCHART_NODE_ID = /flowchart-([A-Za-z0-9_]+)-\d+$/;
const ZOOM_STEP = 1.25;
const MAX_ZOOM = 4;
/** Fitting never shrinks labels below what can be read; a larger diagram opens on its start. */
const MIN_FIT_ZOOM = 0.8;
/** Fitting never blows a tiny diagram up past this. */
const MAX_FIT_ZOOM = 1.5;
/** Space between a diagram and the edge of its frame, in pixels. */
const FRAME_PADDING = 12;
/** Room around a fitted diagram: its padding and a scrollbar on each axis. */
const FIT_MARGIN = 40;
/** How much of a fullscreen diagram stays in view however far it is dragged, in pixels. */
const KEEP_IN_VIEW = 80;
/** Pointer travel in pixels that turns a click into a drag. */
const DRAG_THRESHOLD = 4;

type Size = { width: number; height: number };

/**
 * Natural size of a rendered diagram. Only flowcharts here carry a pixel size; the other types say
 * `width="100%"`, so the `viewBox` every type has is the one reliable source.
 */
function naturalSize(svg: string): Size {
  const [, , width, height] = (/\sviewBox="([^"]+)"/.exec(svg)?.[1] ?? "")
    .split(/[\s,]+/)
    .map(Number);
  return width && height ? { width, height } : { width: 600, height: 400 };
}

/**
 * Scroll offset on one axis that shows a diagram of length `inner` in a frame of length `outer`:
 * centered when it fits, else with its `focus` (0 start, 1 end) as near the middle as its edges
 * allow.
 */
function scrollToShow(outer: number, inner: number, padding: number, focus: number) {
  if (inner + 2 * FRAME_PADDING <= outer) return padding + inner / 2 - outer / 2;
  const start = padding - FRAME_PADDING;
  const end = padding + inner + FRAME_PADDING - outer;
  return Math.min(end, Math.max(start, padding + inner * focus - outer / 2));
}

/**
 * A Mermaid diagram rendered with Streamdown's Mermaid plugin (strict security level). It opens
 * fitted to its frame, as far as labels stay readable, with zoom, fullscreen, copy-source, and SVG
 * download controls. The theme follows light/dark mode. Source that fails to render shows as text
 * with the error and the copy-source control.
 *
 * `onNodeClick` receives the flowchart node ID of a clicked node; clicks are read from the
 * rendered SVG, so Mermaid never needs script or callback directives.
 */
export function MermaidDiagram({
  chart,
  filename,
  title,
  className,
  onNodeClick,
  startAtEnd = false,
}: {
  chart: string;
  /** Base name for the downloaded SVG. */
  filename: string;
  /** Accessible name of the fullscreen view. */
  title: string;
  className?: string;
  onNodeClick?: (nodeId: string) => void;
  /** Open scrolled to the right/bottom end, where a left-to-right timeline is newest. */
  startAtEnd?: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const renderId = `mermaid-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [rendered, setRendered] = useState<{ svg?: string; error?: string }>({});
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    let current = true;
    const instance = mermaid.getMermaid({
      theme: resolvedTheme === "dark" ? "dark" : "neutral",
      fontFamily: "Inter Variable, sans-serif",
      // Layout is measured with this size, so CSS must not change label font size.
      themeVariables: { fontSize: "13px" },
      flowchart: { curve: "basis", nodeSpacing: 24, rankSpacing: 64, padding: 12 },
    });
    // Mermaid sizes boxes to their labels, so a font that arrives later would leave them cut off.
    // Passing the source loads the character sets it uses; without the font, the fallback is drawn.
    document.fonts
      .load('13px "Inter Variable"', chart)
      .catch(() => {})
      .then(() => instance.render(renderId, chart))
      .then(({ svg }) => current && setRendered({ svg }))
      .catch((error: unknown) => {
        if (current) {
          setRendered({ error: error instanceof Error ? error.message : "Rendering failed." });
        }
      });
    return () => {
      current = false;
    };
  }, [chart, renderId, resolvedTheme]);

  const handleClick = (event: React.MouseEvent) => {
    if (!onNodeClick || !(event.target instanceof Element)) return;
    const match = event.target.closest("g.node")?.id.match(FLOWCHART_NODE_ID);
    if (match) {
      setFullscreen(false);
      onNodeClick(match[1]!);
    }
  };

  const copySourceButton = (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="Copy Mermaid source"
      onClick={() =>
        void navigator.clipboard.writeText(chart).then(
          () => toast.success("Diagram source copied"),
          () => toast.error("Could not copy the diagram source"),
        )
      }
    >
      <CopyIcon />
    </Button>
  );

  // Invalid syntax keeps the source readable and copyable, so the diagram can still be fixed.
  if (rendered.error) {
    return (
      <div className="overflow-hidden rounded-lg border bg-background">
        <div className="flex items-center gap-2 border-b py-1 pr-2 pl-3 text-sm text-muted-foreground">
          <TriangleAlertIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">The diagram could not be drawn: {rendered.error}</span>
          {copySourceButton}
        </div>
        <pre className="max-h-[min(70vh,36rem)] overflow-auto p-3 font-mono text-xs">{chart}</pre>
      </div>
    );
  }
  if (!rendered.svg) return <Skeleton className="h-40 rounded-lg" />;

  const view = {
    svg: rendered.svg,
    label: title,
    className: cn(onNodeClick && "[&_g.node]:cursor-pointer", className),
    startAtEnd,
    onClick: handleClick,
  };

  return (
    <div className="overflow-hidden rounded-lg border bg-background">
      <DiagramView
        {...view}
        actions={
          <>
            {copySourceButton}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Download SVG"
              onClick={() => downloadSvg(view.svg, filename)}
            >
              <DownloadIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Open fullscreen"
              onClick={() => setFullscreen(true)}
            >
              <Maximize2Icon />
            </Button>
          </>
        }
      />
      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogContent
          aria-describedby={undefined}
          className="flex h-[94dvh] max-w-[96vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[96vw]"
        >
          <DiagramView
            {...view}
            fullscreen
            heading={<DialogTitle className="min-w-0 truncate">{title}</DialogTitle>}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * The zoom controls and scrollable frame of one diagram. Zoom follows the frame's size until the
 * reader changes it. The buttons, the +, - and 0 keys, a pinch and Ctrl or Cmd with the wheel zoom;
 * dragging pans. In `fullscreen` the plain wheel zooms too; inline it keeps scrolling the page.
 */
function DiagramView({
  svg,
  label,
  className,
  startAtEnd,
  onClick,
  fullscreen = false,
  heading,
  actions,
}: {
  svg: string;
  label: string;
  className?: string;
  startAtEnd: boolean;
  onClick: (event: React.MouseEvent) => void;
  fullscreen?: boolean;
  heading?: ReactNode;
  actions?: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<Size>();
  /** `undefined` follows the fitted zoom. */
  const [chosenZoom, setChosenZoom] = useState<number>();
  const [isDragging, setIsDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; left: number; top: number }>(undefined);
  const pinch = useRef<{ x: number; y: number; distance: number }>(undefined);

  const size = naturalSize(svg);
  const available = room ?? size;
  const widthZoom = available.width / size.width;
  const heightZoom = available.height / size.height;
  const wholeZoom = Math.min(widthZoom, heightZoom);
  // Inline, a tall diagram fills the width and scrolls down; height only limits enlarging.
  const idealZoom = fullscreen ? wholeZoom : Math.min(widthZoom, Math.max(1, heightZoom));
  const fitZoom = Math.min(MAX_FIT_ZOOM, Math.max(MIN_FIT_ZOOM, idealZoom));
  // The whole diagram can always be zoomed into view, however large it is.
  const minZoom = Math.min(0.25, wholeZoom);
  const zoom = chosenZoom ?? fitZoom;

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => {
      // A hidden Tab measures zero; keep the last size so returning to it does not jump. The border
      // box ignores scrollbars, which otherwise could toggle with the zoom they cause.
      if (!element.offsetWidth) return;
      // The inline frame grows with its content up to `max-h-[min(70vh,36rem)]`.
      const height = fullscreen ? element.offsetHeight : Math.min(window.innerHeight * 0.7, 576);
      setRoom({ width: element.offsetWidth - FIT_MARGIN, height: height - FIT_MARGIN });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fullscreen]);

  // Fullscreen is a free canvas: space on every side lets even a fitted diagram be dragged around.
  const padding = { x: FRAME_PADDING, y: FRAME_PADDING };
  if (fullscreen) {
    padding.x = Math.max(FRAME_PADDING, available.width + FIT_MARGIN - KEEP_IN_VIEW);
    padding.y = Math.max(FRAME_PADDING, available.height + FIT_MARGIN - KEEP_IN_VIEW);
  }
  const canPan =
    fullscreen ||
    size.width * zoom > available.width + FIT_MARGIN - 2 * FRAME_PADDING ||
    size.height * zoom > available.height + FIT_MARGIN - 2 * FRAME_PADDING;

  /** Centers the diagram, or shows its first node (its end for a timeline) when it is too large. */
  function place() {
    const element = frame.current;
    const diagram = content.current;
    if (!element || !diagram) return;
    let focus = startAtEnd ? 1 : 0;
    const first = diagram.querySelector("g.node")?.getBoundingClientRect();
    if (first && !startAtEnd) {
      // A fraction, so it also holds while the Dialog scales in.
      const whole = diagram.getBoundingClientRect();
      focus = (first.left + first.width / 2 - whole.left) / whole.width;
    }
    element.scrollLeft = scrollToShow(element.clientWidth, diagram.offsetWidth, padding.x, focus);
    element.scrollTop = scrollToShow(element.clientHeight, diagram.offsetHeight, padding.y, 0);
  }
  const placeOpened = useEffectEvent(place);
  const isMeasured = room !== undefined;
  // The space around a fullscreen diagram follows the frame, so a resize places it again.
  const canvas = fullscreen && room ? `${room.width}x${room.height}` : undefined;
  useLayoutEffect(() => {
    if (isMeasured) placeOpened();
  }, [canvas, isMeasured, startAtEnd, svg]);

  function fit() {
    flushSync(() => setChosenZoom(undefined));
    place();
  }

  /** Zooms so the diagram point under `from` ends up under `to`; both default to the centre. */
  function zoomTo(next: number, from?: { x: number; y: number }, to = from) {
    const element = frame.current;
    const diagram = content.current;
    if (!element || !diagram) return;
    const box = element.getBoundingClientRect();
    const start = from ?? { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    const end = to ?? start;
    const before = diagram.getBoundingClientRect();
    // Scrolling needs the new layout, so it cannot wait for a batched render.
    const limited = Math.min(MAX_ZOOM, Math.max(minZoom, next));
    flushSync(() => setChosenZoom(limited));
    const after = diagram.getBoundingClientRect();
    element.scrollLeft +=
      after.left + ((start.x - before.left) / before.width) * after.width - end.x;
    element.scrollTop +=
      after.top + ((start.y - before.top) / before.height) * after.height - end.y;
  }

  const handleWheel = useEffectEvent((event: WheelEvent) => {
    const isPinch = event.ctrlKey || event.metaKey;
    if (!isPinch && !fullscreen) return;
    event.preventDefault();
    const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY;
    // Trackpads report a pinch as Ctrl with small deltas; a mouse notch is about 100 pixels.
    const speed = isPinch && Math.abs(pixels) < 50 ? 0.01 : 0.002;
    zoomTo(zoom * Math.exp(-pixels * speed), { x: event.clientX, y: event.clientY });
  });
  const handleTouch = useEffectEvent((event: TouchEvent) => {
    const [first, second] = event.touches;
    if (!first || !second) {
      pinch.current = undefined;
      return;
    }
    event.preventDefault();
    const next = {
      x: (first.clientX + second.clientX) / 2,
      y: (first.clientY + second.clientY) / 2,
      distance: Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY),
    };
    const previous = pinch.current;
    pinch.current = next;
    if (previous?.distance) zoomTo((zoom * next.distance) / previous.distance, previous, next);
  });
  // React attaches wheel and touch listeners as passive, which cannot stop the page from zooming.
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => handleWheel(event);
    const onTouch = (event: TouchEvent) => handleTouch(event);
    const touchEvents = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
    element.addEventListener("wheel", onWheel, { passive: false });
    for (const type of touchEvents) element.addEventListener(type, onTouch, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      for (const type of touchEvents) element.removeEventListener(type, onTouch);
    };
  }, []);

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    const x = event.clientX - start.x;
    const y = event.clientY - start.y;
    if (!isDragging) {
      if (Math.hypot(x, y) < DRAG_THRESHOLD) return;
      // Capturing also moves the closing click to the frame, so a drag never opens a node.
      event.currentTarget.setPointerCapture(event.pointerId);
      setIsDragging(true);
    }
    event.currentTarget.scrollLeft = start.left - x;
    event.currentTarget.scrollTop = start.top - y;
  };
  const endDrag = () => {
    drag.current = undefined;
    setIsDragging(false);
  };
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoomTo(zoom * ZOOM_STEP);
    else if (event.key === "-") zoomTo(zoom / ZOOM_STEP);
    else if (event.key === "0") fit();
    else return;
    event.preventDefault();
  };

  const buttonSize = fullscreen ? "icon-sm" : "icon-xs";
  return (
    <>
      <div
        className={cn(
          "flex shrink-0 items-center gap-1 border-b px-2 py-1",
          // The Dialog's close button sits in the top-right corner.
          fullscreen && "py-3.5 pr-14 pl-4",
        )}
      >
        {heading}
        <div className={cn("flex items-center gap-1", heading && "ml-auto")}>
          <Button
            variant="ghost"
            size={buttonSize}
            aria-label="Zoom out"
            disabled={zoom <= minZoom}
            onClick={() => zoomTo(zoom / ZOOM_STEP)}
          >
            <MinusIcon />
          </Button>
          <button
            type="button"
            className="w-11 text-center font-mono text-[11px] text-muted-foreground tabular-nums"
            aria-label="Fit diagram"
            title="Fit diagram"
            onClick={fit}
          >
            {Math.round(zoom * 100)}%
          </button>
          <Button
            variant="ghost"
            size={buttonSize}
            aria-label="Zoom in"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => zoomTo(zoom * ZOOM_STEP)}
          >
            <PlusIcon />
          </Button>
        </div>
        {actions ? <div className="ml-auto flex items-center gap-1">{actions}</div> : null}
      </div>
      <div
        ref={frame}
        role="region"
        aria-label={label}
        tabIndex={0}
        className={cn(
          // One finger scrolls natively; the browser leaves two fingers to the pinch handler.
          "flex touch-pan-x touch-pan-y overflow-auto outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:ring-inset",
          fullscreen
            ? "min-h-0 flex-1 overscroll-contain bg-background [scrollbar-width:none]"
            : "max-h-[min(70vh,36rem)]",
          canPan && (isDragging ? "cursor-grabbing" : "cursor-grab"),
        )}
        onKeyDown={handleKeyDown}
        onPointerDown={(event) => {
          if (!canPan || event.pointerType !== "mouse" || event.button !== 0) return;
          const { scrollLeft: left, scrollTop: top } = event.currentTarget;
          drag.current = { x: event.clientX, y: event.clientY, left, top };
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={endDrag}
      >
        {/* Auto margins centre a small diagram and vanish once it overflows. */}
        <div
          className="m-auto shrink-0"
          style={{ padding: `${padding.y}px ${padding.x}px` }}
          onClick={onClick}
        >
          <div
            ref={content}
            style={{ width: size.width * zoom, height: size.height * zoom }}
            className={className}
          >
            <DiagramSvg svg={svg} />
          </div>
        </div>
      </div>
    </>
  );
}

/** Memoized: React rewrites `innerHTML` on every render of its element, which zooming repeats. */
const DiagramSvg = memo(function DiagramSvg({ svg }: { svg: string }) {
  return (
    <div
      className="size-full [&>svg]:size-full! [&>svg]:max-w-none!"
      // Mermaid sanitizes its output at the strict security level.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
});

function downloadSvg(svg: string, filename: string) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${filename}.svg`;
  link.click();
  URL.revokeObjectURL(url);
}

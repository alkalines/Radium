import { machineMetricBand, type MachineMetricBand } from "contracts/worker/metrics";

import { cn } from "@/lib/utils";
import {
  fitBreakdownLine,
  fitMeterValueText,
  formatBytes,
  type LoadFit,
} from "./local-ai-preflight";

/*
 * Banded meter in the machine-metrics dialog's visual language (shared 80/90% bounds, Signal
 * tokens, idle while stale), local to Local AI so the settings surface does not import a dialog.
 * Colour is never the only channel: `aria-label`/`aria-valuetext` carry the figure for assistive
 * tech, and callers pair the bar with a text value or cue line.
 */

const bandFill: Record<MachineMetricBand, string> = {
  normal: "bg-primary",
  elevated: "bg-signal-awaiting",
  critical: "bg-destructive",
};

/** Unfilled track tinted with the band color, so the remainder reads as the same meter, not a stripe. */
const bandTrack: Record<MachineMetricBand, string> = {
  normal: "bg-primary/10",
  elevated: "bg-signal-awaiting/15",
  critical: "bg-destructive/15",
};

/**
 * One usage meter: optionally a label/value line above a banded bar (the metrics-dialog `Meter`
 * shape), or just the bar (`label` omitted) for quiet inline pressure cues on model rows.
 */
export function LocalAiMeter({
  label,
  percent,
  valueText,
  stale = false,
  thin = false,
}: {
  label?: string;
  /** Usage percent of the whole; values over 100 clamp to a full bar (the band stays critical). */
  percent: number;
  /** Readable figure for the trailing edge / screen readers, e.g. `~9.8 GiB of 24 GiB`. */
  valueText?: string;
  /** Stale reports render idle: the figure is history, not live pressure. */
  stale?: boolean;
  /** Slim bar (h-1.5, no label row) for in-row pressure cues. */
  thin?: boolean;
}) {
  const band = machineMetricBand(percent);
  const clamped = Math.min(100, Math.max(0, percent));
  const bar = (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-valuetext={valueText ?? `${Math.round(clamped)}% used`}
      data-band={stale ? "stale" : band}
      className={cn(
        thin ? "h-1.5" : "h-2",
        "overflow-hidden rounded-full",
        stale ? "bg-signal-idle/15" : bandTrack[band],
      )}
    >
      <div
        className={cn("h-full rounded-full", stale ? "bg-signal-idle" : bandFill[band])}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
  if (!label) return bar;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <span className="truncate text-[13px] text-muted-foreground">{label}</span>
        {valueText ? (
          <span
            className={cn(
              "shrink-0 text-sm tabular-nums",
              !stale && band === "critical" && "text-destructive",
              !stale && band === "elevated" && "text-signal-awaiting",
            )}
          >
            {valueText}
          </span>
        ) : null}
      </div>
      {bar}
    </div>
  );
}

/**
 * The load fit as a meter block: the banded bar of the estimate basis against the selected VRAM
 * (its value text says `~` for a KV-sized estimate and `at least` for the weights-only lower
 * bound), the per-GPU share under tensor parallelism, and the breakdown behind the basis. Shared
 * by the load wizard's Configure and Review steps so neither reduces the fit to headline text.
 * The full headline replaces the meter if the hardware or footprint is unknown.
 */
export function LocalAiFitMeter({ fit }: { fit: LoadFit }) {
  const valueText = fitMeterValueText(fit);
  const breakdown = fitBreakdownLine(fit);
  if (valueText === null || fit.basisBytes === undefined || fit.selectedVramBytes === undefined) {
    return (
      <div className="flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
        <span>{fit.headline}</span>
        {breakdown ? <span>{breakdown}</span> : null}
      </div>
    );
  }
  const budget = fit.budgetBytes ?? fit.selectedVramBytes;
  const over = fit.basisBytes - budget;
  const label = fit.known ? "Full context" : "Weights only";
  return (
    <div className="flex flex-col gap-1.5">
      <LocalAiMeter
        label={fit.verdict === "fits" ? `${label} · fits` : label}
        percent={budget > 0 ? (fit.basisBytes / budget) * 100 : 100}
        valueText={valueText}
      />
      {over > 0 ? (
        <span
          className={cn(
            "text-xs tabular-nums",
            fit.verdict === "spill" ? "text-signal-awaiting" : "text-destructive",
          )}
        >
          {formatBytes(over)} over {fit.budgetBytes ? "budget" : "VRAM"}
          {fit.verdict === "spill" ? " · may spill to RAM" : ""}
        </span>
      ) : null}
      {fit.perGpuBytes !== undefined ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          ≈{formatBytes(fit.perGpuBytes)} per GPU across {fit.gpuCount} GPUs (tensor parallel
          estimate)
        </span>
      ) : null}
      {breakdown ? (
        <span className="text-xs text-muted-foreground tabular-nums">{breakdown}</span>
      ) : null}
    </div>
  );
}

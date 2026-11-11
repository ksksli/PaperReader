import { cn } from "../format";

export interface ProgressProps {
  /** 0..1; omit for an indeterminate bar. */
  value?: number;
  label?: string;
  testId?: string;
  className?: string;
}

export function Progress({ value, label, testId, className }: ProgressProps) {
  const determinate = typeof value === "number" && Number.isFinite(value);
  const percent = determinate ? Math.max(0, Math.min(100, value * 100)) : undefined;
  return (
    <div
      className={cn("progress", !determinate && "progress--indeterminate", className)}
      role="progressbar"
      aria-label={label ?? "进度"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent === undefined ? undefined : Math.round(percent)}
      data-testid={testId}
    >
      <div
        className="progress__fill"
        style={percent === undefined ? undefined : { width: `${percent}%` }}
      />
    </div>
  );
}

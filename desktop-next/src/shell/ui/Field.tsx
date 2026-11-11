import type { ReactNode } from "react";
import { cn } from "../format";

export interface FieldProps {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}

/** Label + control + optional hint, used by the settings dialog. */
export function Field({ label, htmlFor, hint, className, children }: FieldProps) {
  return (
    <div className={cn("field", className)}>
      <label className="field__label" htmlFor={htmlFor}>
        {label}
      </label>
      <div className="field__control">{children}</div>
      {hint ? <div className="field__hint">{hint}</div> : null}
    </div>
  );
}

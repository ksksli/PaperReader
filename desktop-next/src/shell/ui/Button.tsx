import type { AriaRole, ComponentProps, ReactNode } from "react";
import { Button as HeroButton } from "@heroui/react";
import { cn } from "../format";

export type ButtonVariant = "primary" | "default" | "quiet" | "danger";
export type ButtonSize = "sm" | "md" | "icon";

export interface ButtonProps extends Omit<ComponentProps<typeof HeroButton>, "variant" | "size" | "className" | "children"> {
  className?: string;
  children?: ReactNode;
  disabled?: boolean;
  title?: string;
  role?: AriaRole;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
  block?: boolean;
}

/** Compact 28–32px button following the stage 3 design tokens. */
export function Button({
  variant = "default",
  size = "md",
  icon,
  block,
  className,
  children,
  type = "button",
  value,
  ...rest
}: ButtonProps) {
  return (
    <HeroButton
      type={type}
      value={value === undefined ? undefined : String(value)}
      variant={variant === "primary" ? "primary" : variant === "danger" ? "danger" : variant === "quiet" ? "ghost" : "secondary"}
      size="sm"
      isDisabled={rest.disabled}
      isIconOnly={size === "icon"}
      className={cn("btn", `btn--${variant}`, `btn--${size}`, block && "btn--block", className)}
      {...rest}
    >
      {icon ? <span className="btn__icon">{icon}</span> : null}
      {children ? <span className="btn__label">{children}</span> : null}
    </HeroButton>
  );
}

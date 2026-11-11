import type { InputHTMLAttributes } from "react";
import { Input as HeroInput } from "@heroui/react";
import { cn } from "../format";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
}

export function Input({ invalid, className, ...rest }: InputProps) {
  return <HeroInput aria-invalid={invalid || undefined} className={cn("input", invalid && "input--invalid", className)} {...rest} />;
}

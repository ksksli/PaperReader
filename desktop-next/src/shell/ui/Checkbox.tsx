import type { ComponentProps } from "react";
import { Checkbox as HeroCheckbox, Label } from "@heroui/react";
import { cn } from "../format";

export interface CheckboxProps extends Omit<ComponentProps<typeof HeroCheckbox>, "children" | "className" | "onChange"> {
  label: string;
  checked?: boolean;
  disabled?: boolean;
  className?: string;
  onCheckedChange?: (checked: boolean) => void;
}
export function Checkbox({ label, checked, disabled, onCheckedChange, className, ...rest }: CheckboxProps) {
  return <HeroCheckbox className={cn("paper-checkbox", className)} isSelected={checked}
    isDisabled={disabled} onChange={onCheckedChange} {...rest}>
    <HeroCheckbox.Content>
      <HeroCheckbox.Control><HeroCheckbox.Indicator /></HeroCheckbox.Control>
      <Label>{label}</Label>
    </HeroCheckbox.Content>
  </HeroCheckbox>;
}

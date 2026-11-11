import { Select as HeroSelect, ListBox } from "@heroui/react";
import { cn } from "../format";

export interface SelectOption { value: string; label: string; disabled?: boolean; }
export interface SelectProps {
  options: SelectOption[];
  placeholder?: string;
  value: string;
  disabled?: boolean;
  className?: string;
  label?: string;
  onValueChange?: (value: string) => void;
}
export function Select({ options, placeholder, className, value, disabled, label, onValueChange }: SelectProps) {
  return <HeroSelect className={cn("paper-select", className)} aria-label={label ?? "选择选项"}
    value={value} isDisabled={disabled} placeholder={placeholder}
    onChange={key => onValueChange?.(String(key))}>
    <HeroSelect.Trigger><HeroSelect.Value /><HeroSelect.Indicator /></HeroSelect.Trigger>
    <HeroSelect.Popover><ListBox>
      {options.map(option => <ListBox.Item key={option.value} id={option.value}
        textValue={option.label} isDisabled={option.disabled}>{option.label}</ListBox.Item>)}
    </ListBox></HeroSelect.Popover>
  </HeroSelect>;
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../format";

export interface MenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  hint?: string;
  onSelect: () => void;
}

export interface MenuProps {
  open: boolean;
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
  testId?: string;
}

const MENU_WIDTH = 208;
const ITEM_HEIGHT = 30;

/** Context/overflow menu anchored at viewport coordinates. */
export function Menu({ open, x, y, items, onClose, testId }: MenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useEffect(() => {
    if (!open) return undefined;
    const height = items.length * ITEM_HEIGHT + 12;
    setPosition({
      left: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, x, y, items.length, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      className="menu"
      role="menu"
      data-testid={testId}
      style={{ left: position.left, top: position.top, width: MENU_WIDTH }}
    >
      {items.map((item) => (
        <div key={item.id} className="menu__entry">
          {item.separatorBefore ? <div className="menu__separator" role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className={cn("menu__item", item.danger && "menu__item--danger")}
            disabled={item.disabled}
            title={item.hint}
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            {item.icon ? <span className="menu__icon">{item.icon}</span> : null}
            <span className="menu__label">{item.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

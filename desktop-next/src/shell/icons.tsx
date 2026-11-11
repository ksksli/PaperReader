/** Minimal inline SVG icon set (16px grid, currentColor, no dependencies). */
import type { SVGProps } from "react";

type IconProps = Omit<SVGProps<SVGSVGElement>, "width" | "height"> & { size?: number };

function base(size: number | undefined, props: IconProps) {
  return {
    width: size ?? 16,
    height: size ?? 16,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    ...props,
  };
}

export function IconPlus({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

export function IconSearch({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="M10.25 10.25 13.5 13.5" />
    </svg>
  );
}

export function IconSettings({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="8" cy="8" r="2.25" />
      <path d="M8 1.75v1.6M8 12.65v1.6M1.75 8h1.6M12.65 8h1.6M3.6 3.6l1.13 1.13M11.27 11.27l1.13 1.13M12.4 3.6l-1.13 1.13M4.73 11.27 3.6 12.4" />
    </svg>
  );
}

export function IconChevronLeft({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M9.75 3.5 5.25 8l4.5 4.5" />
    </svg>
  );
}

export function IconChevronRight({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M6.25 3.5 10.75 8l-4.5 4.5" />
    </svg>
  );
}

export function IconMore({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <circle cx="3.25" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="12.75" cy="8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconFolder({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M2 4.25h4l1.25 1.5H14v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" />
    </svg>
  );
}

export function IconTrash({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M2.75 4.5h10.5M6 4.5V3.25h4V4.5M4 4.5l.6 8.25h6.8L12 4.5M6.5 7v3.5M9.5 7v3.5" />
    </svg>
  );
}

export function IconDownload({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M8 2.75v6.5M5 6.5 8 9.5l3-3M3 11.75v1h10v-1" />
    </svg>
  );
}

export function IconExternal({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M9.5 2.75h3.75V6.5M13.25 2.75 7 9M11 9.5v3a.75.75 0 0 1-.75.75h-7a.75.75 0 0 1-.75-.75v-7A.75.75 0 0 1 3.5 4.5h3" />
    </svg>
  );
}

export function IconClose({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

export function IconFileText({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <path d="M3.5 2h5.25L12.5 5.75V14h-9ZM8.5 2v4h4M5.5 8.5h5M5.5 11h5" />
    </svg>
  );
}

export function PanelLeftClose({ size, ...props }: IconProps) {
  return <svg {...base(size, props)}><rect x="1.75" y="2" width="12.5" height="12" rx="1.75" /><path d="M5.75 2v12M10.5 6l-2 2 2 2" /></svg>;
}

export function PanelLeftOpen({ size, ...props }: IconProps) {
  return <svg {...base(size, props)}><rect x="1.75" y="2" width="12.5" height="12" rx="1.75" /><path d="M5.75 2v12M8.5 6l2 2-2 2" /></svg>;
}

export function IconPanelLeft({ size, ...props }: IconProps) {
  return (
    <svg {...base(size, props)}>
      <rect x="2" y="3" width="12" height="10" rx="1.25" />
      <path d="M6 3v10" />
    </svg>
  );
}

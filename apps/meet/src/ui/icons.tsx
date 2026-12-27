import type { ReactNode } from "react";
import type { TravelMode } from "../session/protocol";

function Icon({ children }: { readonly children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const MODE_SHAPES: Record<TravelMode, ReactNode> = {
  driving: (
    <>
      <path d="M4 16v-3.2l1.9-5A2.2 2.2 0 0 1 8 6.4h8a2.2 2.2 0 0 1 2.1 1.4l1.9 5V16" />
      <path d="M4 12.8h16M4 16h16M6 16v2M18 16v2" />
    </>
  ),
  cycling: (
    <>
      <circle cx="6" cy="16" r="3.6" />
      <circle cx="18" cy="16" r="3.6" />
      <path d="M6 16l3.5-7h5.5l3 7M9.5 9l3 7H6M8 9h3M15 9l-.8-2.5h2.3" />
    </>
  ),
  walking: (
    <>
      <circle cx="13" cy="4.8" r="1.7" />
      <path d="M12.5 9l-2 5 3.5 2.5 1 4M10.5 14l-1.5 3.5-2.5 2.5M12.5 9l-3.5 1.5L8 13.5M12.5 9l2.5 3 2.8.8" />
    </>
  ),
};

export function ModeIcon({ mode }: { readonly mode: TravelMode }) {
  return <Icon>{MODE_SHAPES[mode]}</Icon>;
}

export function LinkIcon() {
  return (
    <Icon>
      <path d="M10 14a4 4 0 0 0 6 .4l2.5-2.5a4 4 0 0 0-5.7-5.7L11.5 7.5M14 10a4 4 0 0 0-6-.4l-2.5 2.5a4 4 0 0 0 5.7 5.7l1.3-1.3" />
    </Icon>
  );
}

export function FrameIcon() {
  return (
    <Icon>
      <path d="M4 9V6a2 2 0 0 1 2-2h3M15 4h3a2 2 0 0 1 2 2v3M20 15v3a2 2 0 0 1-2 2h-3M9 20H6a2 2 0 0 1-2-2v-3" />
      <circle cx="12" cy="12" r="2.2" />
    </Icon>
  );
}

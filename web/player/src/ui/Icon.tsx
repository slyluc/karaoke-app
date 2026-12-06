import type { ReactNode } from "react";

/** A small hand-drawn icon set (24×24, round strokes) so the app ships no icon font. */
const PATHS = {
  play: <path d="M7 4.5v15l12.5-7.5L7 4.5Z" fill="currentColor" stroke="none" />,
  pause: (
    <>
      <rect x="6" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none" />
      <rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  next: (
    <>
      <path d="M5 5v14l10.5-7L5 5Z" fill="currentColor" stroke="none" />
      <path d="M18.5 5v14" />
    </>
  ),
  restart: (
    <>
      <path d="M4 12a8 8 0 1 0 2.6-5.9" />
      <path d="M4 4.5V9h4.5" />
    </>
  ),
  stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
  plus: <path d="M12 5v14M5 12h14" />,
  trash: (
    <>
      <path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.8 12a1.5 1.5 0 0 0 1.5 1.4h6.4a1.5 1.5 0 0 0 1.5-1.4l.8-12" />
      <path d="M10 11v5.5M14 11v5.5" />
    </>
  ),
  queue: (
    <>
      <path d="M4 6.5h11M4 12h11M4 17.5h7" />
      <path d="M17 14.5v6l4.5-3-4.5-3Z" fill="currentColor" stroke="none" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
    </>
  ),
  micOff: (
    <>
      <path d="M9 9.5V6a3 3 0 0 1 5.6-1.5M15 10v1a3 3 0 0 1-4.6 2.5" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 10.4 5.2M18.5 11.5c0 .9-.2 1.8-.5 2.6M12 18v3M4 4l16 16" />
    </>
  ),
  sliders: (
    <>
      <path d="M6 4v6M6 14v6M12 4v2M12 10v10M18 4v9M18 17v3" />
      <circle cx="6" cy="12" r="2" />
      <circle cx="12" cy="8" r="2" />
      <circle cx="18" cy="15" r="2" />
    </>
  ),
  phone: (
    <>
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
      <path d="M11 18.5h2" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  alert: (
    <>
      <path d="M12 3.5 2.5 20h19L12 3.5Z" />
      <path d="M12 10v4.5M12 17.2v.3" />
    </>
  ),
  upload: (
    <>
      <path d="M12 16V4.5M7.5 9 12 4.5 16.5 9" />
      <path d="M4.5 15.5v3a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-3" />
    </>
  ),
  link: (
    <>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.700L11.800 6.500" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.700 5.700l1.200-1.200" />
    </>
  ),
  fullscreen: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  library: (
    <>
      <path d="M4.500 4.500v15M9 4.500v15" />
      <path d="m13.500 5.500 5 13.500" />
    </>
  ),
  up: <path d="m6 14.500 6-6 6 6" />,
  down: <path d="m6 9.500 6 6 6-6" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.500" />
      <path d="m16 16 4.500 4.500" />
    </>
  ),
  music: (
    <>
      <path d="M9 18V5.500l10-2V16" />
      <circle cx="6.500" cy="18" r="2.500" />
      <circle cx="16.500" cy="16" r="2.500" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4.500 6v5.500c0 4.500 3 8 7.500 9.500 4.500-1.500 7.500-5 7.500-9.500V6L12 3Z" />
      <path d="m9 12 2.200 2.200L15.200 10" />
    </>
  ),
  volume: (
    <>
      <path d="M4 9.500v5h3.500l5 4v-13l-5 4H4Z" />
      <path d="M16 9a4 4 0 0 1 0 6M18.500 6.500a7.500 7.500 0 0 1 0 11" />
    </>
  ),
  minus: <path d="M5 12h14" />,
  retry: (
    <>
      <path d="M20 12a8 8 0 1 1-2.600-5.900" />
      <path d="M20 4.500V9h-4.500" />
    </>
  ),
  edit: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16v4Z" />
      <path d="m13 7 4 4" />
    </>
  ),
  undo: (
    <>
      <path d="M8 5.500 4 9.500l4 4" />
      <path d="M4 9.500h10a5.500 5.500 0 0 1 0 11h-3" />
    </>
  ),
  redo: (
    <>
      <path d="m16 5.500 4 4-4 4" />
      <path d="M20 9.500H10a5.500 5.500 0 0 0 0 11h3" />
    </>
  ),
  loop: (
    <>
      <path d="M17 3.500 20.500 7 17 10.500" />
      <path d="M20.500 7H8a4.500 4.500 0 0 0-4.500 4.500" />
      <path d="M7 20.500 3.500 17 7 13.500" />
      <path d="M3.500 17H16a4.500 4.500 0 0 0 4.500-4.500" />
    </>
  ),
  wand: (
    <>
      <path d="m4 20 10.500-10.500" />
      <path d="M17.500 3v3.500M15.750 4.750h3.500M9 3.500v2.500M7.750 4.750h2.500M19.500 11v2.500M18.250 12.250h2.500" />
    </>
  ),
  back: <path d="M19 12H5M11 6l-6 6 6 6" />,
  split: <path d="M12 4v16M8 9l-4 3 4 3M16 9l4 3-4 3" />,
  join: <path d="M12 4v16M3.500 9l4 3-4 3M20.500 9l-4 3 4 3" />,
  tap: (
    <>
      <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="8" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

import type { ReactNode } from "react";

const SHAPES = {
  back: <path d="M10 4L6 8l4 4" />,
  branch: (
    <>
      <circle cx="4.5" cy="3.5" r="1.7" />
      <circle cx="4.5" cy="12.5" r="1.7" />
      <circle cx="11.5" cy="4.5" r="1.7" />
      <path d="M4.5 5.2v5.6M11.5 6.2c0 2.6-2.2 3.3-7 4.1" />
    </>
  ),
  check: <path d="M3 8.5l3 3 7-7" />,
  chevronDown: <path d="M4 6l4 4 4-4" />,
  chevronRight: <path d="M6 4l4 4-4 4" />,
  chevronUp: <path d="M4 10l4-4 4 4" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  checkout: (
    <>
      <circle cx="8" cy="8" r="2.5" />
      <path d="M8 1.5v4M8 10.5v4" />
    </>
  ),
  cloud: <path d="M4.5 12.5a3 3 0 0 1-.3-5.98A4 4 0 0 1 12 7.2a2.7 2.7 0 0 1-.5 5.3z" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </>
  ),
  download: <path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13.5h11" />,
  file: (
    <>
      <path d="M4 2.5h5.5L12.5 5.5v8H4z" />
      <path d="M9.5 2.5v3h3M6 9h4.5M6 11.5h3" />
    </>
  ),
  filter: <path d="M2 3h12l-4.5 5.5V13l-3-1.5v-3z" />,
  folder: (
    <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
  ),
  host: (
    <>
      <rect x="2" y="2.5" width="12" height="4.5" rx="1.2" />
      <rect x="2" y="9" width="12" height="4.5" rx="1.2" />
      <path d="M4.5 4.7h1M4.5 11.2h1" />
    </>
  ),
  minus: <path d="M3.5 8h9" />,
  more: (
    <g fill="currentColor" stroke="none">
      <circle cx="3.5" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="12.5" cy="8" r="1.3" />
    </g>
  ),
  pencil: <path d="M10.5 2.5l3 3-8 8h-3v-3z" />,
  plus: <path d="M8 3v10M3 8h10" />,
  refresh: <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.7M13.5 2.5v3.2h-3.2" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </>
  ),
  settings: (
    <>
      <path d="M2.5 4.5h7M12.5 4.5h1M2.5 11.5h1M6.5 11.5h7" />
      <circle cx="11" cy="4.5" r="1.5" />
      <circle cx="5" cy="11.5" r="1.5" />
    </>
  ),
  switch: <path d="M2.5 5h10.5M10 2l3 3-3 3M13.5 11H3M6 8l-3 3 3 3" />,
  tag: (
    <>
      <path d="M2 2.5h5.5l6.5 6.5-5 5-6.5-6.5z" />
      <circle cx="5.2" cy="5.7" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  trash: <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 9h6.6l.7-9" />,
  upload: <path d="M8 10V2M4.5 5.5L8 2l3.5 3.5M2.5 13.5h11" />,
  merge: (
    <>
      <circle cx="4.5" cy="3.5" r="1.7" />
      <circle cx="4.5" cy="12.5" r="1.7" />
      <circle cx="11.5" cy="9" r="1.7" />
      <path d="M4.5 5.2v5.6M4.5 5.2c0 2.6 2.3 3.8 5.3 3.8" />
    </>
  ),
  rebase: (
    <>
      <circle cx="4.5" cy="12.5" r="1.7" />
      <circle cx="4.5" cy="3.5" r="1.7" />
      <path d="M4.5 5.2v5.6M8 3.5h5.5M11 1l2.5 2.5L11 6M8 12.5h5.5" />
    </>
  ),
  pick: (
    <>
      <rect x="2.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M8 2.5h4a1.5 1.5 0 0 1 1.5 1.5v4M6.5 7.5v4M4.5 9.5h4" />
    </>
  ),
  revert: <path d="M5.5 2.5l-3 3 3 3M2.5 5.5H9a4 4 0 0 1 0 8H5" />,
  stash: <path d="M2.5 9.5h3l1 2h3l1-2h3M2.5 9.5v4h11v-4L11.5 6M2.5 9.5L4.5 6M8 2v5M5.8 4.9L8 7l2.2-2.1" />,
  warning: (
    <>
      <path d="M8 2L14.5 13.5h-13z" />
      <path d="M8 6.5v3.5M8 11.8v.4" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof SHAPES;

/** Always next to a text or inside a labelled button, so assistive technology skips it. */
export default function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" aria-hidden="true" width={size} height={size} viewBox="0 0 16 16">
      {SHAPES[name]}
    </svg>
  );
}

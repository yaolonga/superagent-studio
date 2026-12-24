const PATHS = {
  menu: <path d="M3 5.5h18M3 12h18M3 18.5h18" />,
  close: <path d="M5 5l14 14M19 5 5 19" />,
  check: <path d="m4 12 5 5L20 6" />,
  search: <><circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" /></>,
  switch: <path d="m7 9 5-5 5 5m-10 6 5 5 5-5" />,
  branch: <><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="6" r="2.5" /><path d="M6 3v12.5M18 8.5c0 7-10 3.5-12 7" /></>,
  inbox: <path d="M4 13 7 5h10l3 8v6H4zm0 0h5l1.5 3h3l1.5-3h5" />,
  activity: <path d="M3 12h4l3-7 4 14 3-7h4" />,
  messages: <path d="M4 6h16v11h-9l-5 3v-3H4zM8 10h8M8 13h5" />,
  radio: <><circle cx="12" cy="12" r="2" /><path d="M7.5 7.5a6.4 6.4 0 0 0 0 9m9-9a6.4 6.4 0 0 1 0 9M4.5 4.5a10.6 10.6 0 0 0 0 15m15-15a10.6 10.6 0 0 1 0 15" /></>,
  terminal: <path d="M3 5h18v14H3zm4 4 3 3-3 3m6 0h4" />,
  palette: <><path d="M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.5-3.3A1.1 1.1 0 0 1 15.3 16H17a4 4 0 0 0 4-4 9 9 0 0 0-9-9Z" /><path d="M6.8 10.5h.01M9 6.8h.01M13.3 6.6h.01M17.1 9.2h.01" strokeWidth="3" /></>,
  overview: (
    <>
      <rect x="3" y="3" width="7" height="10" rx="1.6" />
      <rect x="14" y="3" width="7" height="6" rx="1.6" />
      <rect x="3" y="17" width="7" height="4" rx="1.6" />
      <rect x="14" y="13" width="7" height="8" rx="1.6" />
    </>
  ),
  models: <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3zM12 12l8-4.5M12 12v9M12 12 4 7.5" />,
  plugins: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.6" />
      <rect x="13" y="4" width="7" height="7" rx="1.6" />
      <rect x="4" y="13" width="7" height="7" rx="1.6" />
      <rect x="13" y="13" width="7" height="7" rx="1.6" />
    </>
  ),
  doctor: (
    <>
      <path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6l7-3z" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  identity: (
    <>
      <circle cx="12" cy="8" r="3.4" />
      <path d="M4.8 20c.7-3.6 3.6-5.9 7.2-5.9s6.5 2.3 7.2 5.9" />
    </>
  ),
  folder: (
    <path d="M3 6a2 2 0 0 1 2-2h4l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  ),
  panel: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M9 9v11" />
    </>
  ),
  config: (
    <>
      <path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h12M20 17h0" />
      <circle cx="16" cy="7" r="1.8" />
      <circle cx="10" cy="12" r="1.8" />
      <circle cx="18" cy="17" r="1.8" />
    </>
  ),
  server: (
    <>
      <rect x="3" y="4" width="18" height="7" rx="1.5" />
      <rect x="3" y="13" width="18" height="7" rx="1.5" />
      <path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" />
    </>
  ),
  logs: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4M9 12h6M9 16h4" />
    </>
  ),
  caret: <path d="M9 6l6 6-6 6" />,
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.3-5.6" />
      <path d="M20 4v4h-4" />
    </>
  ),
  play: <path d="m8 5 11 7-11 7V5z" />,
  stop: <rect x="6.5" y="6.5" width="11" height="11" rx="2" />,
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  arrowUp: (
    <>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </>
  ),
  arrowLeft: (
    <>
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </>
  ),
  external: (
    <>
      <path d="M14 5h5v5" />
      <path d="M10 14 19 5" />
      <path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" />
    </>
  ),
  trash: <path d="M5 7h14M10 7V5h4v2M8 7l1 12h6l1-12" />,
  plus: <path d="M12 5v14M5 12h14" />,
  newInstance: (
    <>
      <path d="M5.2 16A7.8 7.8 0 1 1 8.2 18.9C6.8 19.3 5 19.5 4 19.2c.6-.8 1-1.9 1.2-3.2Z" />
      <path d="M12 9v6M9 12h6" />
    </>
  ),
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  newFile: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M12 11v6M9 14h6" />
    </>
  ),
  newFolder: (
    <>
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2.5h7A1.5 1.5 0 0 1 19 10v7.5A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5v-10z" />
      <path d="M11 11.5v5M8.5 14h5" />
    </>
  ),
  collapseAll: (
    <>
      <path d="M7 10l5-5 5 5M7 14l5 5 5-5" />
    </>
  ),
  skills: (
    <>
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </>
  ),
  mcps: (
    <>
      <path d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7zM12 16v5" />
    </>
  ),
  templates: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="12" r="2.5" />
      <path d="M8.5 6h3.5a2 2 0 0 1 2 2v4m-5.5 6h3.5a2 2 0 0 0 2-2v-4m0 0h1.5" />
    </>
  ),
  faq: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.2a2.6 2.6 0 0 1 5 .8c0 1.7-2.5 2.1-2.5 3.6" />
      <circle cx="12" cy="17.2" r="0.6" fill="currentColor" stroke="none" />
    </>
  ),
  github: (
    <>
      <path d="M9 19c-4.4 1.4-4.4-2.2-6.2-2.8M15 21v-3.4a3 3 0 0 0-.8-2.3c2.7-.3 5.5-1.3 5.5-6A4.7 4.7 0 0 0 18.4 6a4.3 4.3 0 0 0-.1-3.2S17.2 2.5 15 4a12.3 12.3 0 0 0-6 0C6.8 2.5 5.7 2.8 5.7 2.8A4.3 4.3 0 0 0 5.6 6a4.7 4.7 0 0 0-1.3 3.3c0 4.7 2.8 5.7 5.5 6A3 3 0 0 0 9 17.6V21" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="M9 3v18" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </>
  ),
  moon: <path d="M20.35 15.35A8.5 8.5 0 0 1 8.65 3.65a8.5 8.5 0 1 0 11.7 11.7Z" />,
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  )
}

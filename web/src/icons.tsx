import type { ReactNode } from 'react';

/**
 * 极简线性图标集（24×24，1.8 描边），避免引入外部图标依赖。
 * 所有图标继承 currentColor，并标记 aria-hidden —— 语义由旁侧文案承担。
 */
export type IconName =
  | 'overview'
  | 'target'
  | 'list'
  | 'terminal'
  | 'shield'
  | 'user-check'
  | 'lock'
  | 'folder-x'
  | 'folder-check'
  | 'hash'
  | 'activity'
  | 'cloud'
  | 'database'
  | 'refresh'
  | 'play'
  | 'check'
  | 'x'
  | 'alert'
  | 'chevron'
  | 'copy'
  | 'clock'
  | 'cpu'
  | 'arrow-right'
  | 'info'
  | 'history';

const PATHS: Record<IconName, ReactNode> = {
  overview: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="2" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.5" />
      <circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  list: (
    <>
      <path d="M8.5 6h12M8.5 12h12M8.5 18h12" />
      <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" strokeWidth="2.4" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M7.5 9.5l3 2.5-3 2.5M13 15h3.5" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.2l7 2.9v5c0 4.4-2.9 7.7-7 9-4.1-1.3-7-4.6-7-9v-5l7-2.9z" />
      <path d="M9.2 12l2 2 3.6-4" />
    </>
  ),
  'user-check': (
    <>
      <circle cx="9.5" cy="8" r="3.3" />
      <path d="M3.5 19.5c.4-3 2.9-5 6-5 1.3 0 2.5.3 3.5.9" />
      <path d="M15.5 17.2l2 2 3.6-4" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.6" />
      <path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5" />
      <path d="M12 14.5v2" />
    </>
  ),
  'folder-x': (
    <>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l1.9 2h7.3a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5z" />
      <path d="M9.8 12.2l4.4 4.4M14.2 12.2l-4.4 4.4" />
    </>
  ),
  'folder-check': (
    <>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l1.9 2h7.3a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5z" />
      <path d="M9.5 14.2l2 2 3.8-4.2" />
    </>
  ),
  hash: <path d="M5 9.5h14M5 14.5h14M10 4L8.2 20M15.8 4L14 20" />,
  activity: <path d="M3 12.5h4l2.6-7 4.8 13 2.6-6H21" />,
  cloud: (
    <path d="M7.6 18.5h9a4.2 4.2 0 0 0 .6-8.4 6 6 0 0 0-11.6-1.2 4.7 4.7 0 0 0 2 9.6z" />
  ),
  database: (
    <>
      <ellipse cx="12" cy="6" rx="7.5" ry="3" />
      <path d="M4.5 6v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6" />
      <path d="M4.5 12v6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3v-6" />
    </>
  ),
  refresh: (
    <>
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </>
  ),
  play: <path d="M8 5.5v13l10.5-6.5L8 5.5z" fill="currentColor" stroke="none" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  alert: (
    <>
      <path d="M12 4.2l8.8 15.3H3.2L12 4.2z" />
      <path d="M12 10v4.2M12 17.1h.01" />
    </>
  ),
  chevron: <path d="M6.5 9.5l5.5 5.5 5.5-5.5" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2.5" />
      <path d="M5.5 15V6.8A2.3 2.3 0 0 1 7.8 4.5H15" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
  cpu: (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2.6" />
      <rect x="9.6" y="9.6" width="4.8" height="4.8" rx="1.2" />
      <path d="M9 2.8V6M15 2.8V6M9 18v3.2M15 18v3.2M2.8 9H6M2.8 15H6M18 9h3.2M18 15h3.2" />
    </>
  ),
  'arrow-right': <path d="M5 12h13.5M13 6.5l5.5 5.5-5.5 5.5" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.8" />
      <path d="M12 11v5M12 7.9h.01" />
    </>
  ),
  history: (
    <>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.7-6.2" />
      <path d="M3.5 4.5v4h4" />
      <path d="M12 8v4.4l3 1.8" />
    </>
  ),
};

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}

export function Icon({ name, size = 18, className, strokeWidth = 1.8 }: IconProps): JSX.Element {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}

/** 品牌标识：圆角方块内的脉冲折线（Runtime Safety Inspector）。 */
export function BrandMark({ size = 36 }: { size?: number }): JSX.Element {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="rsi-brand-gradient" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#6B8BFF" />
          <stop offset="1" stopColor="#2B3FBF" />
        </linearGradient>
      </defs>
      <rect width="40" height="40" rx="11" fill="url(#rsi-brand-gradient)" />
      <path
        d="M8.5 21h5.6l3.1-8 5.2 14 3.1-6h5.9"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

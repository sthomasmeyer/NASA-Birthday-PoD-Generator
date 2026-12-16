/*
 * Shared Data-Source Identity Icons (Inline W3C SVG)
 * ---------------------------------------------------------------------------
 * Used consistently across both the main Observatory telemetry badges and the
 * Latency Lab race lanes so Red Floppy = Local Storage, Green Globe = Edge CDN,
 * and Blue Telescope = NASA Origin everywhere in the application.
 */

import React from 'react';

export function FloppyDiskIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.85'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z' />
      <path d='M17 21v-8H7v8' />
      <path d='M7 3v5h8' />
    </svg>
  );
}

export function GlobeIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.85'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <circle cx='12' cy='12' r='9' />
      <path d='M3 12h18' />
      <path d='M12 3a13.5 13.5 0 0 1 0 18' />
      <path d='M12 3a13.5 13.5 0 0 0 0 18' />
    </svg>
  );
}

export function TelescopeIcon({ size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.85'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M3.5 11.8l13.9-7.6 2.2 5-14.9 5.1z' />
      <path d='M14.3 5.9l1.9 4.3' />
      <path d='M11.5 12.2L7 21' />
      <path d='M11.5 12.2L16 21' />
      <path d='M11.5 12.2V20' />
    </svg>
  );
}

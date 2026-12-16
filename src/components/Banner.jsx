import React from 'react';
import '../styles/Banner.css';

function WaypointsLabIcon() {
  return (
    <svg
      className='Banner-lab-icon'
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <circle cx='12' cy='4.5' r='2.5' />
      <path d='m10.2 6.3-3.9 3.9' />
      <circle cx='4.5' cy='12' r='2.5' />
      <path d='M7 12h10' />
      <circle cx='19.5' cy='12' r='2.5' />
      <path d='m13.8 17.7 3.9-3.9' />
      <circle cx='12' cy='19.5' r='2.5' />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg
      className='Banner-theme-icon'
      width='15'
      height='15'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <circle cx='12' cy='12' r='4.5' />
      <line x1='12' y1='2' x2='12' y2='4.5' />
      <line x1='12' y1='19.5' x2='12' y2='22' />
      <line x1='4.93' y1='4.93' x2='6.7' y2='6.7' />
      <line x1='17.3' y1='17.3' x2='19.07' y2='19.07' />
      <line x1='2' y1='12' x2='4.5' y2='12' />
      <line x1='19.5' y1='12' x2='22' y2='12' />
      <line x1='4.93' y1='19.07' x2='6.7' y2='17.3' />
      <line x1='17.3' y1='6.7' x2='19.07' y2='4.93' />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      className='Banner-theme-icon'
      width='15'
      height='15'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' />
    </svg>
  );
}

const Banner = ({
  theme,
  onToggleTheme,
  onOpenLatencyLab,
  onPreloadLatencyLab,
  dateControls,
}) => {
  return (
    <header className='Banner'>
      <div className='Banner-identity'>
        <span className='Banner-signal-dot' aria-hidden='true' />
        <h1 className='Banner-title'>
          NASA Astronomy Picture of the Day
          <span className='Banner-subtitle'>: A Chronological Observatory</span>
        </h1>
      </div>

      <div className='Banner-deck-right'>
        {dateControls}

        {dateControls && <span className='Banner-divider' aria-hidden='true' />}

        <div className='Banner-controls'>
          <button
            type='button'
            className='Banner-lab-btn instrument-badge'
            onPointerEnter={onPreloadLatencyLab}
            onFocus={onPreloadLatencyLab}
            onClick={onOpenLatencyLab}
          >
            <WaypointsLabIcon />
            <span>LATENCY LAB</span>
          </button>

          <button
            type='button'
            className='Banner-theme-toggle'
            onClick={onToggleTheme}
            aria-pressed={theme === 'dark'}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          >
            {theme === 'dark' ? <MoonIcon /> : <SunIcon />}
          </button>
        </div>
      </div>
    </header>
  );
};

export default Banner;

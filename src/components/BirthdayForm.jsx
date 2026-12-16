import React from 'react';
import { getApodCalendarToday } from '../api/apod';
import '../styles/BirthdayForm.css';

const MONTHS = [
  { value: 1, label: '01 - January' },
  { value: 2, label: '02 - February' },
  { value: 3, label: '03 - March' },
  { value: 4, label: '04 - April' },
  { value: 5, label: '05 - May' },
  { value: 6, label: '06 - June' },
  { value: 7, label: '07 - July' },
  { value: 8, label: '08 - August' },
  { value: 9, label: '09 - September' },
  { value: 10, label: '10 - October' },
  { value: 11, label: '11 - November' },
  { value: 12, label: '12 - December' },
];

const DAY_OPTIONS_BY_LENGTH = {
  29: Array.from({ length: 29 }, (_, idx) => ({
    value: idx + 1,
    label: String(idx + 1).padStart(2, '0'),
  })),
  30: Array.from({ length: 30 }, (_, idx) => ({
    value: idx + 1,
    label: String(idx + 1).padStart(2, '0'),
  })),
  31: Array.from({ length: 31 }, (_, idx) => ({
    value: idx + 1,
    label: String(idx + 1).padStart(2, '0'),
  })),
};

export function getDaysInMonth(selectedMonth) {
  const m = Number(selectedMonth);
  if (m === 2) {
    // Allow Feb 29 for leap-year birthdays (1996, 2000, ..., 2024).
    return 29;
  }
  if (m === 4 || m === 6 || m === 9 || m === 11) {
    return 30;
  }
  return 31;
}

function BirthdayForm({
  birthday,
  selectedYear,
  latestYear,
  onDateChange,
  onSelectToday,
}) {
  const { month: todayMonth, day: todayDay } = getApodCalendarToday();

  const month = birthday?.month ?? todayMonth;
  const maxVal = getDaysInMonth(month);
  const day = Math.min(birthday?.day ?? todayDay, maxVal);
  const isTodaySelected =
    month === todayMonth &&
    day === todayDay &&
    selectedYear === latestYear;

  // WHY: Clamp `day` synchronously inside `handleMonthChange` rather than in a
  // post-render `useEffect` so switching from e.g. May 31 to February never
  // emits an invalid intermediate `(2, 31)` date.
  const handleMonthChange = (event) => {
    const nextMonth = Number(event.target.value);
    const nextMax = getDaysInMonth(nextMonth);
    const clampedDay = Math.min(day, nextMax);
    onDateChange(nextMonth, clampedDay);
  };

  const handleDayChange = (event) => {
    const nextDay = Number(event.target.value);
    onDateChange(month, nextDay);
  };

  const dayOptions = DAY_OPTIONS_BY_LENGTH[maxVal] || DAY_OPTIONS_BY_LENGTH[31];

  return (
    <div
      className='BirthdayForm-controls'
      role='group'
      aria-label='Archive Date Dials'
    >
      <select
        className='BirthdayForm-select numeric-readout'
        value={month}
        onChange={handleMonthChange}
        aria-label='Month'
      >
        {MONTHS.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>

      <select
        className='BirthdayForm-select BirthdayForm-select--day numeric-readout'
        value={day}
        onChange={handleDayChange}
        aria-label='Day of Month'
      >
        {dayOptions.map((d) => (
          <option key={d.value} value={d.value}>
            {d.label}
          </option>
        ))}
      </select>

      <button
        type='button'
        className='BirthdayForm-today instrument-badge'
        onClick={onSelectToday}
        disabled={isTodaySelected}
      >
        TODAY
      </button>
    </div>
  );
}

export default BirthdayForm;

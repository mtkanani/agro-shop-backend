/**
 * Shop-local (India, Asia/Kolkata = UTC+05:30, no DST) day/month boundary helpers.
 *
 * The server may run in UTC (Render), but shops operate in IST, so "today" / "this month"
 * must be computed against IST wall-clock boundaries. All functions return real UTC instants
 * (JS Date objects) suitable for Prisma `gte` / `lte` filters.
 */

const IST_OFFSET_MINUTES = 330;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function toDate(input) {
  if (input === undefined || input === null || input === '') return new Date();
  return input instanceof Date ? new Date(input.getTime()) : new Date(input);
}

/**
 * IST calendar parts of an instant: { year, month (0-11), day (1-31), weekday (0=Sun) }
 */
function istParts(input) {
  const shifted = new Date(toDate(input).getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

/** UTC instant of IST midnight for the given IST calendar date */
function istMidnight(year, month, day) {
  return new Date(Date.UTC(year, month, day) - IST_OFFSET_MS);
}

function startOfDayIST(input) {
  const { year, month, day } = istParts(input);
  return istMidnight(year, month, day);
}

function endOfDayIST(input) {
  return new Date(startOfDayIST(input).getTime() + DAY_MS - 1);
}

/** Start of the IST month. `month` is 0-based. Accepts either (date) or (year, month). */
function startOfMonthIST(yearOrDate, month) {
  if (month === undefined) {
    const p = istParts(yearOrDate);
    return istMidnight(p.year, p.month, 1);
  }
  return istMidnight(yearOrDate, month, 1);
}

/** End of the IST month (last ms). `month` is 0-based. Accepts either (date) or (year, month). */
function endOfMonthIST(yearOrDate, month) {
  let y = yearOrDate;
  let m = month;
  if (month === undefined) {
    const p = istParts(yearOrDate);
    y = p.year;
    m = p.month;
  }
  return new Date(istMidnight(y, m + 1, 1).getTime() - 1);
}

/** Shift an instant by N IST calendar days (IST has no DST so this is exact) */
function addDays(input, days) {
  return new Date(toDate(input).getTime() + days * DAY_MS);
}

/** 'YYYY-MM-DD' of the instant in IST */
function istDateKey(input) {
  const { year, month, day } = istParts(input);
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 'YYYY-MM' of the instant in IST */
function istMonthKey(input) {
  const { year, month } = istParts(input);
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

module.exports = {
  IST_OFFSET_MINUTES,
  IST_OFFSET_MS,
  istParts,
  istMidnight,
  startOfDayIST,
  endOfDayIST,
  startOfMonthIST,
  endOfMonthIST,
  addDays,
  istDateKey,
  istMonthKey,
};

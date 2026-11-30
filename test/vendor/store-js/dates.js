// Calendar dates, as 'YYYY-MM-DD' strings in the user's local time zone.
//
// A due date is a day on the calendar, not an instant: "due on the 3rd" should
// stay the 3rd if the user flies somewhere. So dates are stored as plain
// strings with no time zone, and string comparison orders them.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const p2 = (n) => String(n).padStart(2, '0');

export function isDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  return localDateOf(toJsDate(s)) === s;
}

function localDateOf(d) {
  return `${String(d.getFullYear()).padStart(4, '0')}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// The local calendar date at an instant (milliseconds since the epoch).
export function localDate(ms) {
  return localDateOf(new Date(ms));
}

// Local midnight at the start of the date, as a JS Date (for formatting).
export function toJsDate(date) {
  const [y, m, d] = date.split('-').map(Number);
  const js = new Date(2000, 0, 1);
  js.setFullYear(y, m - 1, d);
  return js;
}

export function addDays(date, n) {
  const js = toJsDate(date);
  js.setDate(js.getDate() + n);
  return localDateOf(js);
}

// Which group a due date falls in, relative to today.
export function dueBucket(dueDate, today) {
  if (dueDate < today) return 'overdue';
  if (dueDate === today) return 'today';
  if (dueDate === addDays(today, 1)) return 'tomorrow';
  return 'later';
}

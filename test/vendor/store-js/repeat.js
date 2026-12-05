// Repeating tasks: the rule stored on a task, and the date it gives next.
//
// A task's `repeat` field is null or a rule:
//
//   { every: 'day' | 'week' | 'month' | 'year', interval: 1..999,
//     weekdays: [0..6],   // 'week' only, if any: Sunday is 0; sorted, no repeats
//     monthDay: 1..31 }   // 'month' and 'year' only: the day of the month aimed for
//
// The rule is anchored to the task's due date: the next occurrence is due
// `interval` days, weeks, months or years after it. With `weekdays`, it is due
// on the next of those days in the due date's week (weeks begin on Sunday),
// or, if none is left, on the first of them `interval` weeks on. Months and
// years aim for `monthDay`, or the last day of a month that is shorter, so a
// task due on the 31st is due on the 30th in April and the 31st again in May. `monthDay` is kept in step with the due date by the store;
// it differs from the due date's day only after such a short month.
//
// Microsoft To Do's choices map onto this: Daily, Weekdays (every week on
// 1-5), Weekly, Monthly, Yearly, and "every N" of any of them.

import { addDays, isDate } from './dates.js';

export const REPEAT_UNITS = ['day', 'week', 'month', 'year'];
export const MAX_INTERVAL = 999;

const isInterval = (v) => Number.isInteger(v) && v >= 1 && v <= MAX_INTERVAL;
const isWeekday = (v) => Number.isInteger(v) && v >= 0 && v <= 6;
const isMonthDay = (v) => Number.isInteger(v) && v >= 1 && v <= 31;

function rule(every, interval, weekdays, monthDay) {
  const r = { every, interval };
  if (every === 'week' && weekdays.length) r.weekdays = weekdays;
  if ((every === 'month' || every === 'year') && monthDay !== null) r.monthDay = monthDay;
  return r;
}

// A stored value as a rule, or null if it is not one. Not trusted: a usable
// `every` is enough, and anything else that is unusable is read as absent.
export function readRepeat(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !REPEAT_UNITS.includes(v.every)) return null;
  const weekdays = Array.isArray(v.weekdays) ? [...new Set(v.weekdays.filter(isWeekday))].sort((a, b) => a - b) : [];
  return rule(v.every, isInterval(v.interval) ? v.interval : 1, weekdays, isMonthDay(v.monthDay) ? v.monthDay : null);
}

// A rule given by the caller, checked, as it is to be stored for a task due
// on `dueDate`. Throws TypeError if it is not a usable rule. `monthDay` is
// not taken from the caller: it is the due date's day.
export function makeRepeat(input, dueDate) {
  if (!input || typeof input !== 'object' || !REPEAT_UNITS.includes(input.every)) throw new TypeError(`Bad repeat: ${JSON.stringify(input)}`);
  const interval = input.interval ?? 1;
  if (!isInterval(interval)) throw new TypeError(`Bad repeat interval: ${input.interval}`);
  let weekdays = [];
  if (input.weekdays != null) {
    if (input.every !== 'week' || !Array.isArray(input.weekdays) || !input.weekdays.every(isWeekday)) throw new TypeError(`Bad repeat weekdays: ${JSON.stringify(input.weekdays)}`);
    weekdays = [...new Set(input.weekdays)].sort((a, b) => a - b);
  }
  return rule(input.every, interval, weekdays, dayOf(dueDate));
}

// The rule with `monthDay` moved to a new due date's day, for when the user
// changes the due date.
export function withDueDate(repeat, dueDate) {
  return rule(repeat.every, repeat.interval, repeat.weekdays ?? [], dayOf(dueDate));
}

// The day of the week of a date, Sunday 0 to Saturday 6.
export function weekday(date) {
  let [y, m, d] = parts(date);
  if (m < 3) y--;
  return (y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4][m - 1] + d) % 7;
}

// The due date of the occurrence after one due on `date`, or null if there is
// none (it would be after the year 9999).
export function nextDue(repeat, date) {
  const { every, interval } = repeat;
  let next;
  if (every === 'day') next = addDays(date, interval);
  else if (every === 'week' && !repeat.weekdays) next = addDays(date, 7 * interval);
  else if (every === 'week') {
    const today = weekday(date);
    const later = repeat.weekdays.find((d) => d > today);
    next = later !== undefined ? addDays(date, later - today) : addDays(date, 7 * interval - today + repeat.weekdays[0]);
  } else next = addMonths(date, (every === 'year' ? 12 : 1) * interval, repeat.monthDay ?? dayOf(date));
  return isDate(next) ? next : null;
}

// A time (ms) moved on by whole calendar days, keeping its local time of day:
// where a task's next occurrence is due `days` later, so is its reminder.
export function shiftTime(ms, days) {
  const d = new Date(ms);
  const before = d.getTime();
  d.setDate(d.getDate() + days);
  const after = ms + (d.getTime() - before);
  return Number.isFinite(after) ? after : null;
}

// Whole days from date a to date b.
export function daysBetween(a, b) {
  return Math.round((dayNumber(b) - dayNumber(a)) / 86_400_000);
}

const parts = (date) => date.split('-').map(Number);
const dayOf = (date) => parts(date)[2];
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const monthLength = (y, m) => (m === 2 ? (isLeap(y) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31);
const p2 = (n) => String(n).padStart(2, '0');

function dayNumber(date) {
  const [y, m, d] = parts(date);
  const js = new Date(0);
  js.setUTCFullYear(y, m - 1, d);
  return js.getTime();
}

function addMonths(date, n, monthDay) {
  const [y, m] = parts(date);
  const index = y * 12 + (m - 1) + n;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${String(year).padStart(4, '0')}-${p2(month)}-${p2(Math.min(monthDay, monthLength(year, month)))}`;
}

// Import from Microsoft To Do.
//
// The source is a dump of the local database that the To Do web app
// (to-do.live.com / to-do.office.com) keeps in the browser: an object
//
//   { 'todo_<account id>': { lists: [...], tasks: [...], steps: [...], ... } }
//
// as produced by the snippet in MSTODO_DUMP_SNIPPET, which the user runs in
// that page's developer console. Microsoft's official API was not usable for
// this (it does not serve every account, and omits My Day and ordering); the
// web app's own copy has everything.
//
// What the import does:
//
// - Each list, task and step gets an id derived from Microsoft's id, so
//   importing the same data twice, or on two devices that later sync, creates
//   nothing twice.
// - Records that already exist here are left exactly as they are, including
//   ones since deleted. Importing again adds what is new and never undoes
//   local changes.
// - Microsoft's default list becomes the built-in Tasks list.
// - Brought across: titles, notes (as plain text), importance, completion,
//   due dates, My Day, steps, and the manual order of lists and tasks.
// - A reminder at a time still to come becomes the task's reminder. One
//   whose time has passed is not brought to life.
// - An open task's repeat rule becomes its `repeat` (see repeat.js) if it is
//   one of the kinds To Do offers: daily, weekly (on given days or not),
//   monthly or yearly on a day of the month, every so many of each. Others
//   (Outlook's "the second Tuesday", say) are not understood. Completed tasks
//   do not repeat here: To Do has made their next occurrence already.
// - Repeat rules and reminders are also kept as Microsoft stored them, in
//   the task's `imported` field, so that nothing is lost: the ones taken,
//   and the kinds that are not understood.
// - Not imported: file attachments, categories, list themes.

import { INBOX } from '../todo.js';
import { keyBetween } from '../order.js';
import { isDate } from '../dates.js';
import { derivedId } from '../ids.js';
import { makeRepeat, MAX_INTERVAL } from '../repeat.js';
import { htmlToText } from './html.js';

// Run in the developer console of the To Do web app, signed in. It reads the
// page's local database, prints a summary, and downloads it as a file. It
// makes no network requests.
export const MSTODO_DUMP_SNIPPET = `(async () => {
  const out = {};
  for (const { name } of await indexedDB.databases()) {
    if (!name.startsWith('todo_')) continue;
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(name);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    out[name] = {};
    for (const store of ['lists', 'tasks', 'steps', 'linkedEntities']) {
      if (!db.objectStoreNames.contains(store)) continue;
      out[name][store] = await new Promise((res, rej) => {
        const r = db.transaction(store).objectStore(store).getAll();
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    db.close();
  }
  console.table(Object.entries(out).flatMap(([database, stores]) =>
    Object.entries(stores).map(([store, rows]) => ({ database, store, rows: rows.length }))));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
  a.download = 'microsoft-todo-export.json';
  a.click();
})();`;

const isRows = (v) => Array.isArray(v) && v.every((r) => r && typeof r === 'object');

// The account's data within a dump, or null if this is not a dump. If the
// browser held more than one account, the one with the most tasks is used.
function findAccount(data) {
  if (!data || typeof data !== 'object') return null;
  let best = null;
  for (const [name, db] of Object.entries(data)) {
    if (!name.startsWith('todo_') || !db || !isRows(db.lists) || !isRows(db.tasks)) continue;
    if (!best || db.tasks.length > best.tasks.length) best = db;
  }
  return best;
}

export function isMsTodoDump(data) {
  return findAccount(data) !== null;
}

// ---- reading Microsoft's values

const text = (v) => (typeof v === 'string' ? v : '');
const stamp = (v) => text(v?.date_time);

// An instant, stored as UTC without saying so: '2022-04-15T13:53:57.780'
function instant(v) {
  const ms = Date.parse(`${stamp(v).replace(/(\.\d{3})\d+$/, '$1')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

// A calendar day: '2022-05-08', or the day part of a longer value.
function day(v) {
  const d = stamp(v).slice(0, 10);
  return isDate(d) ? d : null;
}

// Completion is recorded as a day only. Use the middle of that day, local
// time, so that it shows as that day wherever the device is.
function completion(task) {
  const d = day(task.completed_at);
  if (!d) return task.completed ? instant(task.last_modified_at) ?? 0 : null;
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd, 12).getTime();
}

// The task's reminder, if it is at a time and that time is still to come.
function reminderTime(task, now) {
  if (task.reminder?.reminder_type !== 'TimeBased') return null;
  const at = instant(task.reminder.reminder_date);
  return at !== null && at > now ? at : null;
}

const REPEAT_TYPES = { daily: 'day', weekly: 'week', absolutemonthly: 'month', absoluteyearly: 'year' };
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// The task's repeat rule as ours, for a task due on `dueDate`, or null if it
// has none or it is of a kind not understood here. Days of the week may be
// names ('Monday') or numbers (Sunday 0).
function repeatRule(recurrence, dueDate) {
  const every = REPEAT_TYPES[text(recurrence?.type).toLowerCase()];
  if (!every) return null;
  const interval = Number(recurrence.interval);
  const days = Array.isArray(recurrence.days_of_week) ? recurrence.days_of_week : [];
  const weekdays = days.map((d) => (typeof d === 'string' ? WEEKDAYS.indexOf(d.toLowerCase()) : d));
  if (!weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return null;
  return makeRepeat({
    every,
    interval: Number.isInteger(interval) && interval >= 1 ? Math.min(interval, MAX_INTERVAL) : 1,
    weekdays: every === 'week' ? weekdays : null,
  }, dueDate);
}

// A stable id of our own for one of Microsoft's.
async function idFor(kind, sourceId) {
  return derivedId(`mstodo:${kind}:${sourceId}`);
}

const sourceId = (row) => text(row.remote_id) || text(row.id) || text(row.local_id);
const byPositionDesc = (a, b) => (b.position ?? 0) - (a.position ?? 0);
const byPositionAsc = (a, b) => (a.position ?? 0) - (b.position ?? 0);

// What a dump contains, without importing it:
//   { lists, open, completed, oldestCompleted, newestCompleted }
// (the last two are 'YYYY-MM-DD' or null)
export function summarizeMsTodoDump(data) {
  const account = findAccount(data);
  if (!account) throw new Error('This is not a Microsoft To Do export file');
  const done = account.tasks.filter((t) => t.completed).map((t) => day(t.completed_at)).filter(Boolean).sort();
  return {
    lists: account.lists.length,
    open: account.tasks.filter((t) => !t.completed).length,
    completed: account.tasks.filter((t) => t.completed).length,
    oldestCompleted: done[0] ?? null,
    newestCompleted: done.at(-1) ?? null,
  };
}

// Import a dump into a TodoStore.
//
// completedSince: 'YYYY-MM-DD'. Tasks completed before that day are left
//   out. null (the default) imports them all.
//
// Resolves to a summary:
//   { lists, tasks, steps: { added, existing }, reminders, repeating,
//     skippedOldCompleted, keptForLater: { repeating, reminders }, notImported: { attachments } }
// where `reminders` counts open tasks that came with a reminder still to
// come, `repeating` open tasks that repeat, and keptForLater counts open
// tasks whose repeat rule, or reminder, of a kind not understood here was
// stored but will not act.
export async function importMsTodo(store, data, { completedSince = null } = {}) {
  const account = findAccount(data);
  if (!account) throw new Error('This is not a Microsoft To Do export file');
  if (completedSince !== null && !isDate(completedSince)) throw new TypeError(`Bad date: ${completedSince}`);
  const { replica } = store;
  const now = store.now();
  const changes = [];
  const result = {
    lists: { added: 0, existing: 0 },
    tasks: { added: 0, existing: 0 },
    steps: { added: 0, existing: 0 },
    reminders: 0,
    repeating: 0,
    skippedOldCompleted: 0,
    keptForLater: { repeating: 0, reminders: 0 },
    notImported: { attachments: isRows(account.linkedEntities) ? account.linkedEntities.length : 0 },
  };
  const add = (kind, type, id, fields) => {
    if (replica.get(id)) {
      result[kind].existing++;
      return;
    }
    result[kind].added++;
    changes.push({ id, type, fields });
  };

  // ---- lists, in the order they were shown, after any lists already here
  const listIds = new Map(); // Microsoft's list id -> ours
  let listOrder = store.lists().at(-1)?.order ?? null;
  for (const list of [...account.lists].sort(byPositionDesc)) {
    if (list.is_default_folder || list.id === 'inbox') {
      listIds.set(list.id, INBOX);
      continue;
    }
    const id = await idFor('list', sourceId(list));
    listIds.set(list.id, id);
    listOrder = keyBetween(listOrder, null);
    add('lists', 'list', id, { name: text(list.title).trim() || 'Untitled list', order: listOrder, createdAt: now, deleted: false });
  }

  // ---- tasks, each list in its manual order
  const taskIds = new Map(); // Microsoft's task id -> ours
  const orders = new Map(); // our list id -> last order key given out
  for (const task of [...account.tasks].sort(byPositionDesc)) {
    const listId = listIds.get(task.list_id);
    const title = text(task.title).trim();
    if (!listId || !title) continue;
    const completedAt = completion(task);
    if (completedAt !== null && completedSince !== null && (day(task.completed_at) ?? '') < completedSince) {
      result.skippedOldCompleted++;
      continue;
    }
    const id = await idFor('task', sourceId(task));
    taskIds.set(task.id, id);
    const order = keyBetween(orders.get(listId) ?? null, null);
    orders.set(listId, order);

    // A rule counts from the due date, so a repeating task needs one. To Do
    // gives them one; failing that, the rule's start, or today.
    const dueDate = day(task.due_date);
    const anchor = dueDate ?? day(task.recurrence?.start_date) ?? store.today();
    const repeat = completedAt === null && task.recurrence ? repeatRule(task.recurrence, anchor) : null;
    const fields = {
      listId,
      title,
      note: htmlToText(task.note),
      important: Number(task.importance) > 0,
      completedAt,
      myDay: day(task.committed_day),
      dueDate: repeat ? anchor : dueDate,
      reminder: reminderTime(task, now),
      repeat,
      order,
      createdAt: instant(task.created_at) ?? now,
      deleted: false,
    };
    const imported = {};
    if (task.recurrence) imported.recurrence = task.recurrence;
    if (task.reminder && task.reminder.reminder_type !== 'None') imported.reminder = task.reminder;
    if (Object.keys(imported).length) {
      fields.imported = { from: 'microsoft-todo', ...imported };
    }
    if (completedAt === null && !replica.get(id)) {
      if (repeat) result.repeating++;
      else if (imported.recurrence) result.keptForLater.repeating++;
      if (fields.reminder !== null) result.reminders++;
      else if (imported.reminder && imported.reminder.reminder_type !== 'TimeBased') result.keptForLater.reminders++;
    }
    add('tasks', 'task', id, fields);
  }

  // ---- steps
  const stepOrders = new Map();
  for (const step of isRows(account.steps) ? [...account.steps].sort(byPositionAsc) : []) {
    const taskId = taskIds.get(step.task_id);
    const title = text(step.title).trim();
    if (!taskId || !title) continue;
    const order = keyBetween(stepOrders.get(taskId) ?? null, null);
    stepOrders.set(taskId, order);
    add('steps', 'step', await idFor('step', sourceId(step)), {
      taskId, title, completed: !!step.completed, order, createdAt: instant(step.created_at) ?? now, deleted: false,
    });
  }

  // One commit: one moment in time, and one write to storage.
  if (changes.length) replica.commit(changes);
  await replica.flushed();
  return result;
}

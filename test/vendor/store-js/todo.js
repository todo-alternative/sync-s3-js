// The task manager's data model, on top of a Replica.
//
// Four record types:
//
//   list  { name, groupId, order, createdAt, deleted }
//   group { name, order, createdAt, deleted }
//   task  { listId, title, note, important, completedAt, myDay, myDayOrder,
//           dueDate, reminder, repeat, order, createdAt, deleted }
//   step  { taskId, title, completed, order, createdAt, deleted }
//
// Notes on the model:
//
// - Every task belongs to a list. The built-in "Tasks" list has the fixed id
//   INBOX and no record of its own, so every device agrees on it without
//   having to sync anything.
// - A list may be in a group: `groupId` is the group's id, or null. Groups
//   hold lists only, not other groups. A list whose group does not exist
//   (deleted, or not heard of yet) is read as being in none.
// - Groups and the lists in no group share one order, so they can be mixed;
//   the lists in a group are ordered among themselves.
// - `myDay` holds the date the task was added to My Day. It is in My Day only
//   while that is today's date, so My Day empties itself overnight.
// - `completedAt` is a time (ms) or null. `dueDate` is 'YYYY-MM-DD' or null.
// - `reminder` is a time (ms) or null: the moment the user asked to be
//   reminded of the task. It is an instant, unlike `dueDate`, so it comes at
//   the same moment wherever the device is. Nothing writes it but the user:
//   it stays as it is once its time has passed, and when the task is
//   completed. A reminder is acted on only while its task is open, so a task
//   completed and reopened before the time is still reminded of. This code
//   only stores reminders; delivering them is up to each app.
// - `repeat` is null or a rule (see repeat.js) anchored to `dueDate`. Each
//   occurrence of a repeating task is a task of its own: completing one
//   creates the next, due on the rule's next date, with its title, note,
//   importance, list, steps (not done) and rule, and its reminder moved on by
//   as many days as its due date. The next one's id is derived from the
//   completed one's, so two devices that both complete it create one task,
//   not two; and it is written provisionally (Replica.commit), so a device
//   that creates it late does not undo edits made to it meanwhile.
// - Deleting a list hides its tasks, and deleting a task hides its steps, by
//   derivation: only the one record is marked deleted.
// - `order` is a fractional key (see order.js).
// - `myDayOrder` is another, for the task's place in My Day, which the user
//   arranges separately from its place in its list. It is written whenever
//   a task enters My Day, so one left over from an earlier day never counts.
//   Tasks without one (from before there was such a thing) come last.
//
// Reads return plain view objects, rebuilt after each change. Treat them as
// read-only.

import { Replica } from './replica.js';
import { MemoryBackend } from './backends/memory.js';
import { keyBetween, compareOrder, isOrderKey } from './order.js';
import { localDate, isDate, addDays } from './dates.js';
import { isRecord } from './record.js';
import { newId, derivedId } from './ids.js';
import { readRepeat, makeRepeat, withDueDate, nextDue, shiftTime, daysBetween } from './repeat.js';

export const INBOX = 'inbox';
export const SMART_VIEWS = ['myday', 'important', 'planned'];
export const EXPORT_FORMAT = 'todo-alternative-export';

const DAY = 86_400_000;
const RECENT_DAYS = 7;

// The groups of My Day suggestions, in the order they are shown.
export const SUGGESTION_GROUPS = ['yesterday', 'overdue', 'today', 'upcoming', 'recent'];

const byNewest = (a, b) => b.createdAt - a.createdAt || compareOrder(a, b);
const byCompletion = (a, b) => b.completedAt - a.completedAt || compareOrder(a, b);
// As arranged in My Day; tasks never given a place there come last, newest first.
const byMyDay = (a, b) => {
  if (a.myDayOrder === null || b.myDayOrder === null) return (a.myDayOrder === null) - (b.myDayOrder === null) || byNewest(a, b);
  return a.myDayOrder < b.myDayOrder ? -1 : a.myDayOrder > b.myDayOrder ? 1 : compareOrder(a, b);
};
const byDue = (a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : byNewest(a, b));
const byReminder = (a, b) => a.reminder - b.reminder || byNewest(a, b);

const text = (v) => (typeof v === 'string' ? v : '');
const orderOf = (v) => (isOrderKey(v) ? v : 'V');
const timeOf = (v) => (Number.isFinite(v) ? v : 0);
const isTime = (v) => Number.isFinite(v);

export class TodoStore {
  // Options are passed to Replica.open. With no backend, data lives in memory.
  static async open({ backend = new MemoryBackend(), channel = null, now = Date.now } = {}) {
    const replica = await Replica.open({ backend, channel, now });
    return new TodoStore(replica, { now });
  }

  constructor(replica, { now = Date.now } = {}) {
    this.replica = replica;
    this.now = now;
    this._idx = null;
    replica.subscribe(() => { this._idx = null; });
  }

  // fn({ ids, origin }) after every change. See Replica.subscribe.
  subscribe(fn) {
    return this.replica.subscribe(fn);
  }

  onError(fn) {
    return this.replica.onError(fn);
  }

  flushed() {
    return this.replica.flushed();
  }

  close() {
    return this.replica.close();
  }

  today() {
    return localDate(this.now());
  }

  // ------------------------------------------------------------ lists

  // The user's own lists, in the order they are shown: a group's lists are
  // where the group is. The built-in Tasks list is not included.
  lists() {
    return this._index().lists;
  }

  // The same lists with the groups they are in, in the order shown: each item
  // is { list } for a list in no group, or { group, lists }.
  outline() {
    return this._index().outline;
  }

  hasList(id) {
    return id === INBOX || this._index().listById.has(id);
  }

  getList(id) {
    return this._index().listById.get(id) ?? null;
  }

  // New lists go last in the group given, or last of all.
  createList(name, { groupId = null } = {}) {
    if (groupId !== null && !this.getGroup(groupId)) throw new Error(`No such group: ${groupId}`);
    const id = newId();
    this.replica.commit([{
      id,
      type: 'list',
      fields: {
        name: text(name).trim() || 'Untitled list',
        groupId,
        order: keyBetween(this._siblings(groupId).at(-1)?.order ?? null, null),
        createdAt: this.now(),
        deleted: false,
      },
    }]);
    return id;
  }

  renameList(id, name) {
    const clean = text(name).trim();
    if (!clean || !this.getList(id)) return;
    this.replica.commit([{ id, type: 'list', fields: { name: clean } }]);
  }

  deleteList(id) {
    if (!this.getList(id)) return;
    this.replica.commit([{ id, type: 'list', fields: { deleted: true } }]);
  }

  // Move a list to just ahead of `before`, or to the end if null. `groupId` is
  // the group to put it in, or null for none; left out, it stays in the one it
  // is in. `before` is a list in that group or, for none, a list in no group
  // or a group.
  moveList(id, { before = null, groupId } = {}) {
    const list = this.getList(id);
    if (!list) return;
    const to = groupId === undefined ? list.groupId : groupId;
    if (to !== null && !this.getGroup(to)) throw new Error(`No such group: ${to}`);
    this._place('list', this._siblings(to), id, before, { fields: to === list.groupId ? {} : { groupId: to } });
  }

  // ------------------------------------------------------------ groups of lists

  getGroup(id) {
    return this._index().groupById.get(id) ?? null;
  }

  // New groups go last, and are empty.
  createGroup(name) {
    const id = newId();
    this.replica.commit([{
      id,
      type: 'group',
      fields: {
        name: text(name).trim() || 'Untitled group',
        order: keyBetween(this._siblings(null).at(-1)?.order ?? null, null),
        createdAt: this.now(),
        deleted: false,
      },
    }]);
    return id;
  }

  renameGroup(id, name) {
    const clean = text(name).trim();
    if (!clean || !this.getGroup(id)) return;
    this.replica.commit([{ id, type: 'group', fields: { name: clean } }]);
  }

  // Move a group to just ahead of `before` (a group, or a list in no group),
  // or to the end if null.
  moveGroup(id, { before = null } = {}) {
    if (!this.getGroup(id)) return;
    this._place('group', this._siblings(null), id, before);
  }

  // Delete a group but not its lists, which take its place. (One added to it
  // meanwhile on another device ends up in no group too: see above.)
  deleteGroup(id) {
    if (!this.getGroup(id)) return;
    const siblings = this._siblings(null);
    const lists = this._siblings(id);
    const at = siblings.findIndex((s) => s.id === id);
    const keys = this._keysFor(siblings.filter((s) => s.id !== id), at, lists);
    const changes = [{ id, type: 'group', fields: { deleted: true } }];
    for (const { id: listId } of lists) {
      changes.push({ id: listId, type: 'list', fields: { groupId: null, order: keys.get(listId) } });
      keys.delete(listId);
    }
    for (const s of siblings) if (keys.has(s.id)) changes.push({ id: s.id, type: s.type, fields: { order: keys.get(s.id) } });
    this.replica.commit(changes);
  }

  // ------------------------------------------------------------ tasks

  getTask(id) {
    return this._index().taskById.get(id) ?? null;
  }

  // New tasks go to the top of their list. A task that repeats is due today
  // if no due date is given.
  addTask({ title, listId = INBOX, important = false, myDay = false, dueDate = null, reminder = null, repeat = null, note = '' } = {}) {
    const clean = text(title).trim();
    if (!clean) return null;
    if (!this.hasList(listId)) throw new Error(`No such list: ${listId}`);
    if (dueDate !== null && !isDate(dueDate)) throw new TypeError(`Bad due date: ${dueDate}`);
    if (reminder !== null && !isTime(reminder)) throw new TypeError(`Bad reminder: ${reminder}`);
    if (repeat !== null) {
      dueDate ??= this.today();
      repeat = makeRepeat(repeat, dueDate);
    }
    const id = newId();
    this.replica.commit([{
      id,
      type: 'task',
      fields: {
        listId,
        title: clean,
        note: text(note),
        important: !!important,
        completedAt: null,
        myDay: myDay ? this.today() : null,
        myDayOrder: myDay ? this._topOfMyDay() : null,
        dueDate,
        reminder,
        repeat,
        order: this._topOf(listId),
        createdAt: this.now(),
        deleted: false,
      },
    }]);
    return id;
  }

  // patch may contain: title, note, dueDate, listId. Clearing the due date of
  // a repeating task stops it repeating; changing it moves the rule's day of
  // the month along with it.
  updateTask(id, patch) {
    const task = this.getTask(id);
    if (!task) return;
    const fields = {};
    if ('title' in patch) {
      const clean = text(patch.title).trim();
      if (clean) fields.title = clean;
    }
    if ('note' in patch) fields.note = text(patch.note);
    if ('dueDate' in patch) {
      if (patch.dueDate !== null && !isDate(patch.dueDate)) throw new TypeError(`Bad due date: ${patch.dueDate}`);
      fields.dueDate = patch.dueDate;
      if (task.repeat) fields.repeat = patch.dueDate === null ? null : withDueDate(task.repeat, patch.dueDate);
    }
    if ('listId' in patch && patch.listId !== task.listId) {
      if (!this.hasList(patch.listId)) throw new Error(`No such list: ${patch.listId}`);
      fields.listId = patch.listId;
      fields.order = this._topOf(patch.listId);
    }
    this.replica.commit([{ id, type: 'task', fields }]);
  }

  // Completing a repeating task also creates its next occurrence, unless that
  // exists already (it was completed before, and reopened).
  setCompleted(id, completed) {
    const task = this.getTask(id);
    if (!task || task.completed === !!completed) return;
    const now = this.now();
    this.replica.commit([
      { id, type: 'task', fields: { completedAt: completed ? now : null } },
      ...(completed ? this._nextOccurrence(task, now) : []),
    ]);
  }

  setImportant(id, important) {
    if (!this.getTask(id)) return;
    this.replica.commit([{ id, type: 'task', fields: { important: !!important } }]);
  }

  // A task added to My Day goes to the top of it.
  setMyDay(id, inMyDay) {
    const task = this.getTask(id);
    if (!task || task.myDay === !!inMyDay) return;
    this.replica.commit([{ id, type: 'task', fields: inMyDay ? { myDay: this.today(), myDayOrder: this._topOfMyDay() } : { myDay: null } }]);
  }

  // Set the time (ms) the user is to be reminded of a task, or clear it with
  // null. Setting it again later is how a reminder is snoozed.
  setReminder(id, time) {
    if (time !== null && !isTime(time)) throw new TypeError(`Bad reminder: ${time}`);
    if (!this.getTask(id)) return;
    this.replica.commit([{ id, type: 'task', fields: { reminder: time } }]);
  }

  // Make a task repeat, with a rule { every, interval, weekdays } (see
  // repeat.js), or stop it with null. A task with no due date is made due
  // today, as the rule counts from the due date.
  setRepeat(id, repeat) {
    const task = this.getTask(id);
    if (repeat === null) {
      if (task) this.replica.commit([{ id, type: 'task', fields: { repeat: null } }]);
      return;
    }
    const dueDate = task?.dueDate ?? this.today();
    const rule = makeRepeat(repeat, dueDate);
    if (!task) return;
    this.replica.commit([{ id, type: 'task', fields: { dueDate, repeat: rule } }]);
  }

  // The due date the next occurrence of a repeating task will have, or null.
  nextDueDate(id) {
    const task = this.getTask(id);
    return task?.repeat ? nextDue(task.repeat, task.dueDate ?? this.today()) : null;
  }

  deleteTask(id) {
    if (!this.getTask(id)) return;
    this.replica.commit([{ id, type: 'task', fields: { deleted: true } }]);
  }

  // Move a task, within its list, to just ahead of task `before` (or to the
  // end of the open tasks if null).
  moveTask(id, { before = null } = {}) {
    const task = this.getTask(id);
    if (!task) return;
    this._place('task', this.tasksIn(task.listId).open, id, before);
  }

  // ------------------------------------------------------------ steps

  addStep(taskId, title) {
    const task = this.getTask(taskId);
    const clean = text(title).trim();
    if (!task || !clean) return null;
    const id = newId();
    this.replica.commit([{
      id,
      type: 'step',
      fields: {
        taskId,
        title: clean,
        completed: false,
        order: keyBetween(task.steps.at(-1)?.order ?? null, null),
        createdAt: this.now(),
        deleted: false,
      },
    }]);
    return id;
  }

  // patch may contain: title, completed.
  updateStep(id, patch) {
    if (!this._index().stepById.has(id)) return;
    const fields = {};
    if ('title' in patch) {
      const clean = text(patch.title).trim();
      if (clean) fields.title = clean;
    }
    if ('completed' in patch) fields.completed = !!patch.completed;
    this.replica.commit([{ id, type: 'step', fields }]);
  }

  deleteStep(id) {
    if (!this._index().stepById.has(id)) return;
    this.replica.commit([{ id, type: 'step', fields: { deleted: true } }]);
  }

  moveStep(id, { before = null } = {}) {
    const step = this._index().stepById.get(id);
    const task = step && this.getTask(step.taskId);
    if (!task) return;
    this._place('step', task.steps, id, before);
  }

  // Move a task, within My Day, to just ahead of task `before` (or to the
  // end of the open tasks if null). Its place in its list does not change.
  moveInMyDay(id, { before = null } = {}) {
    const task = this.getTask(id);
    if (!task?.myDay) return;
    this._place('task', this.tasksIn('myday').open, id, before, { field: 'myDayOrder' });
  }

  // ------------------------------------------------------------ views

  // Tasks shown in a view, as { open, completed }. `viewId` is 'myday',
  // 'important', 'planned', INBOX or a list id.
  //
  // - My Day: tasks added to My Day today, open ones as the user arranged them.
  // - Important and Planned show open tasks only; Planned is sorted by due date.
  // - A list shows open tasks in their manual order, then completed tasks,
  //   most recently completed first.
  tasksIn(viewId) {
    const cached = this._index().views.get(viewId);
    if (cached) return cached;
    const all = [...this._index().taskById.values()];
    let open;
    let completed = [];
    if (viewId === 'important') {
      open = all.filter((t) => t.important && !t.completed).sort(byNewest);
    } else if (viewId === 'planned') {
      open = all.filter((t) => t.dueDate && !t.completed).sort(byDue);
    } else {
      const inView = viewId === 'myday' ? all.filter((t) => t.myDay) : all.filter((t) => t.listId === viewId);
      open = inView.filter((t) => !t.completed).sort(viewId === 'myday' ? byMyDay : compareOrder);
      completed = inView.filter((t) => t.completed).sort(byCompletion);
    }
    const result = { open, completed };
    this._index().views.set(viewId, result);
    return result;
  }

  // Number of open tasks in each view, keyed by view id.
  counts() {
    const counts = { myday: 0, important: 0, planned: 0, [INBOX]: 0 };
    for (const list of this.lists()) counts[list.id] = 0;
    for (const t of this._index().taskById.values()) {
      if (t.completed) continue;
      counts[t.listId]++;
      if (t.myDay) counts.myday++;
      if (t.important) counts.important++;
      if (t.dueDate) counts.planned++;
    }
    return counts;
  }

  // Tasks whose title, note or steps contain the query, as { open, completed }.
  search(query) {
    const q = text(query).trim().toLowerCase();
    const result = { open: [], completed: [] };
    if (!q) return result;
    for (const t of this._index().taskById.values()) {
      const hit = t.title.toLowerCase().includes(q)
        || t.note.toLowerCase().includes(q)
        || t.steps.some((s) => s.title.toLowerCase().includes(q));
      if (hit) (t.completed ? result.completed : result.open).push(t);
    }
    result.open.sort(byNewest);
    result.completed.sort(byCompletion);
    return result;
  }

  // Tasks worth adding to My Day, as [{ group, tasks }] in SUGGESTION_GROUPS
  // order, leaving out empty groups. Only open tasks not already in My Day
  // are suggested, each in the first group it fits:
  //
  // - yesterday: in My Day yesterday and not finished, by newest.
  // - overdue:   due before today, by due date.
  // - today:     due today, by newest.
  // - upcoming:  due after today, by due date.
  // - recent:    created in the last RECENT_DAYS days, by newest.
  suggestions() {
    const { today, lastMyDay } = this._index();
    const yesterday = addDays(today, -1);
    const since = this.now() - RECENT_DAYS * DAY;
    const groups = Object.fromEntries(SUGGESTION_GROUPS.map((g) => [g, []]));
    for (const t of this._index().taskById.values()) {
      if (t.completed || t.myDay) continue;
      if (lastMyDay.get(t.id) === yesterday) groups.yesterday.push(t);
      else if (t.dueDate && t.dueDate < today) groups.overdue.push(t);
      else if (t.dueDate === today) groups.today.push(t);
      else if (t.dueDate) groups.upcoming.push(t);
      else if (t.createdAt >= since) groups.recent.push(t);
    }
    groups.yesterday.sort(byNewest);
    groups.overdue.sort(byDue);
    groups.today.sort(byNewest);
    groups.upcoming.sort(byDue);
    groups.recent.sort(byNewest);
    return SUGGESTION_GROUPS.filter((g) => groups[g].length).map((group) => ({ group, tasks: groups[group] }));
  }

  // Open tasks that have a reminder, soonest first, whether or not its time
  // has passed. An app that notifies takes the ones still to come from here.
  reminders() {
    const idx = this._index();
    idx.reminders ??= [...idx.taskById.values()].filter((t) => t.reminder !== null && !t.completed).sort(byReminder);
    return idx.reminders;
  }

  // What a task added while looking at a view should start with.
  defaultsFor(viewId) {
    if (viewId === 'myday') return { listId: INBOX, myDay: true };
    if (viewId === 'important') return { listId: INBOX, important: true };
    if (viewId === 'planned') return { listId: INBOX, dueDate: this.today() };
    return { listId: this.hasList(viewId) ? viewId : INBOX };
  }

  // ------------------------------------------------------------ backup

  // Everything, including deleted records and stamps, as a JSON-safe object.
  // Importing it into any replica merges it; nothing newer is overwritten.
  exportData() {
    return {
      format: EXPORT_FORMAT,
      version: 1,
      exportedAt: new Date(this.now()).toISOString(),
      records: [...this.replica.all()],
    };
  }

  // Returns the number of records that changed.
  importData(data) {
    if (data?.format !== EXPORT_FORMAT || !Array.isArray(data.records)) throw new Error('Not a todo-alternative export file');
    if (data.version !== 1) throw new Error(`Export file version ${data.version} is not supported`);
    if (!data.records.every(isRecord)) throw new Error('Export file contains invalid records');
    return this.replica.merge(data.records).size;
  }

  // ------------------------------------------------------------ internals

  // The records that create the occurrence after `task`, as commit changes:
  // none if it does not repeat or its next occurrence exists already.
  _nextOccurrence(task, now) {
    if (!task.repeat) return [];
    const from = task.dueDate ?? this.today();
    const dueDate = nextDue(task.repeat, from);
    const id = derivedId(`repeat:${task.id}`);
    if (dueDate === null || this.replica.get(id)) return [];
    const changes = [{
      id,
      type: 'task',
      provisional: true,
      fields: {
        listId: task.listId,
        title: task.title,
        note: task.note,
        important: task.important,
        completedAt: null,
        myDay: null,
        myDayOrder: null,
        dueDate,
        reminder: task.reminder === null ? null : shiftTime(task.reminder, daysBetween(from, dueDate)),
        repeat: task.repeat,
        order: task.order,
        createdAt: now,
        deleted: false,
      },
    }];
    for (const step of task.steps) {
      const stepId = derivedId(`repeat:${step.id}`);
      if (this.replica.get(stepId)) continue;
      changes.push({
        id: stepId,
        type: 'step',
        provisional: true,
        fields: { taskId: id, title: step.title, completed: false, order: step.order, createdAt: now, deleted: false },
      });
    }
    return changes;
  }

  _topOf(listId) {
    return keyBetween(null, this.tasksIn(listId).open[0]?.order ?? null);
  }

  _topOfMyDay() {
    return keyBetween(null, this.tasksIn('myday').open[0]?.myDayOrder ?? null);
  }

  // What is ordered together, as [{ id, type, order }]: the lists in a group,
  // or for null the groups and the lists in no group.
  _siblings(groupId) {
    const { outline, groupById } = this._index();
    if (groupId !== null) return groupById.has(groupId) ? outline.find((o) => o.group?.id === groupId).lists.map((l) => ({ id: l.id, type: 'list', order: l.order })) : [];
    return outline.map(({ list, group }) => (group ? { id: group.id, type: 'group', order: group.order } : { id: list.id, type: 'list', order: list.order }));
  }

  // Order keys (id -> key) that put `items` at index `at` among `others`,
  // which are sorted and do not include them. Others are given a new key only
  // if there is no room between the two neighbours.
  _keysFor(others, at, items, field = 'order') {
    let key = others[at - 1]?.[field] ?? null;
    const next = others[at]?.[field] ?? null;
    const keys = new Map();
    if ((key !== null && next !== null && key >= next) || others.some((s) => s[field] === null)) {
      // Two neighbours share a key: two devices each generated it without
      // seeing the other's. There is no room between them, so renumber. The
      // same if a sibling has no key at all (only in My Day).
      key = null;
      for (const s of [...others.slice(0, at), ...items, ...others.slice(at)]) keys.set(s.id, (key = keyBetween(key, null)));
    } else {
      for (const s of items) keys.set(s.id, (key = keyBetween(key, next)));
    }
    return keys;
  }

  // Give `id` an order key that puts it just ahead of `beforeId` among
  // `siblings` (which are sorted, and may include the item itself). `field` is
  // the key that orders them; `fields` is what else to write to the item.
  _place(type, siblings, id, beforeId, { field = 'order', fields = {} } = {}) {
    if (id === beforeId) return;
    const others = siblings.filter((s) => s.id !== id);
    let at = beforeId === null ? others.length : others.findIndex((s) => s.id === beforeId);
    if (at < 0) at = others.length;
    const keys = this._keysFor(others, at, [{ id }], field);
    const types = new Map(others.map((s) => [s.id, s.type ?? type]));
    this.replica.commit([...keys].map(([key, value]) => ({
      id: key, type: types.get(key) ?? type, fields: { ...(key === id ? fields : {}), [field]: value },
    })));
  }

  _index() {
    const today = this.today();
    if (this._idx?.today === today) return this._idx;

    const listById = new Map();
    const groupById = new Map();
    const taskById = new Map();
    const stepById = new Map();
    const lastMyDay = new Map(); // task id -> the date it was last in My Day, if not today
    for (const r of this.replica.all()) {
      const f = r.f;
      if (f.deleted) continue;
      if (r.type === 'list') {
        listById.set(r.id, { id: r.id, name: text(f.name), groupId: text(f.groupId) || null, order: orderOf(f.order), createdAt: timeOf(f.createdAt) });
      } else if (r.type === 'group') {
        groupById.set(r.id, { id: r.id, name: text(f.name), order: orderOf(f.order), createdAt: timeOf(f.createdAt) });
      } else if (r.type === 'task') {
        const completedAt = Number.isFinite(f.completedAt) ? f.completedAt : null;
        if (isDate(f.myDay) && f.myDay !== today) lastMyDay.set(r.id, f.myDay);
        taskById.set(r.id, {
          id: r.id,
          listId: text(f.listId) || INBOX,
          title: text(f.title),
          note: text(f.note),
          important: !!f.important,
          completed: completedAt !== null,
          completedAt,
          myDay: f.myDay === today,
          myDayOrder: isOrderKey(f.myDayOrder) ? f.myDayOrder : null,
          dueDate: isDate(f.dueDate) ? f.dueDate : null,
          reminder: isTime(f.reminder) ? f.reminder : null,
          repeat: readRepeat(f.repeat),
          order: orderOf(f.order),
          createdAt: timeOf(f.createdAt),
          steps: [],
        });
      } else if (r.type === 'step') {
        stepById.set(r.id, {
          id: r.id,
          taskId: text(f.taskId),
          title: text(f.title),
          completed: !!f.completed,
          order: orderOf(f.order),
          createdAt: timeOf(f.createdAt),
        });
      }
    }
    for (const [id, task] of taskById) {
      if (task.listId !== INBOX && !listById.has(task.listId)) taskById.delete(id);
    }
    for (const [id, step] of stepById) {
      const task = taskById.get(step.taskId);
      if (task) task.steps.push(step);
      else stepById.delete(id);
    }
    for (const task of taskById.values()) task.steps.sort(compareOrder);

    const inGroup = new Map([...groupById.keys()].map((id) => [id, []]));
    const top = [...groupById.values()];
    for (const list of listById.values()) {
      if (!groupById.has(list.groupId)) list.groupId = null;
      (inGroup.get(list.groupId) ?? top).push(list);
    }
    for (const lists of inGroup.values()) lists.sort(compareOrder);
    const outline = top.sort(compareOrder).map((item) => (groupById.get(item.id) === item ? { group: item, lists: inGroup.get(item.id) } : { list: item }));

    this._idx = {
      today,
      outline,
      lists: outline.flatMap((o) => o.lists ?? [o.list]),
      listById,
      groupById,
      taskById,
      stepById,
      lastMyDay,
      views: new Map(),
      reminders: null,
    };
    return this._idx;
  }
}

'use strict';

import { NOTE_STAGE, createItemId, normalizeNote, normalizeState, normalizeTask } from './streamer-planner-model.js';

const COLLECTIONS = ['tasks', 'notes', 'events'];
const ITEM_ID = /^[a-zA-Z0-9_-]{1,100}$/;

function index(items = []) {
  return new Map(items.map(item => [item.id, item]));
}

// Both sides use the model's canonical field order. Missing items represent deletions.
export function sameItem(left, right) {
  return left === right || JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function itemKeys(items) {
  return new Set(items.map(({ collection, id }) => `${collection}:${id}`));
}

export function nextPlannerBatch({ planner, base, conflicts }) {
  const blocked = itemKeys(conflicts);
  const savedNotes = index(base.notes);
  const links = new Map(planner.notes.filter(note => note.promotedTaskId &&
    note.promotedTaskId !== savedNotes.get(note.id)?.promotedTaskId).map(note => [note.promotedTaskId, note.id]));
  const promotions = new Map();
  const deletes = [];
  const edits = [];
  for (const collection of COLLECTIONS) {
    const before = index(base[collection]);
    for (const value of planner[collection]) {
      const { id } = value;
      const linkedNote = collection === 'tasks' && !before.has(id) && links.get(id);
      if (blocked.has(`${collection}:${id}`)) {
        if (linkedNote) blocked.add(`notes:${linkedNote}`);
      } else if (linkedNote) {
        promotions.set(linkedNote, { collection, id, value });
      } else if (!sameItem(value, before.get(id))) edits.push({ collection, id, value });
      before.delete(id);
    }
    for (const id of before.keys()) {
      if (!blocked.has(`${collection}:${id}`)) deletes.push({ collection, id, value: null });
    }
  }
  // A new promoted task must never commit ahead of its note, even at the batch boundary.
  const batch = deletes.slice(0, 100);
  for (const edit of edits) {
    const task = edit.collection === 'notes' && promotions.get(edit.id);
    if (batch.length + (task ? 2 : 1) > 100) break;
    if (task) batch.push(task);
    batch.push(edit);
  }
  return batch;
}

function reconcilePromotions(planner, base, incoming) {
  const previous = index(base?.tasks);
  const local = index(planner.tasks);
  const remote = index(incoming.tasks);
  const notes = index(incoming.notes);
  planner.notes = planner.notes.map(note => {
    const mine = local.get(note.promotedTaskId);
    const theirs = remote.get(notes.get(note.id)?.promotedTaskId);
    if (!mine || !theirs || previous.has(mine.id) || previous.has(theirs.id) ||
        remote.has(mine.id) || local.has(theirs.id)) return note;

    // Two clients promoted the same note independently. Keep the server identity;
    // divergent local edits then go through the normal same-task conflict path.
    local.delete(mine.id);
    const original = normalizeTask({ ...theirs, title: note.body, stage: NOTE_STAGE[note.type], done: false });
    const candidate = normalizeTask({ ...mine, id: theirs.id, createdAt: theirs.createdAt });
    if (!sameItem(candidate, original)) local.set(theirs.id, candidate);
    return normalizeNote({ ...note, promotedTaskId: theirs.id });
  });
  planner.tasks = [...local.values()];
}

export function mergePlannerSnapshot(record, data, rejected = false) {
  if (!Number.isSafeInteger(data?.revision) || data.revision < (record.base?.revision ?? 0)) return null;
  const normalized = normalizeState({ ...data, version: 3 });
  const base = { revision: data.revision };
  const planner = { ...record.planner };
  reconcilePromotions(planner, record.base, normalized);
  const blocked = itemKeys(record.conflicts);
  const conflicts = [];
  const uncertain = [];
  let sentItemChanged = false;
  for (const collection of COLLECTIONS) {
    const items = data[collection];
    const values = normalized[collection];
    if (!Array.isArray(items) || values.length !== items.length || index(values).size !== values.length ||
        items.some(item => !ITEM_ID.test(item.id) || !item.id || !Number.isFinite(Date.parse(item.createdAt)))) return null;
    base[collection] = values;
    const before = index(record.base?.[collection]);
    const local = index(planner[collection]);
    const remote = index(values);
    const sent = new Map(record.sending.filter(change => change.collection === collection).map(change => [change.id, change.value]));
    for (const id of new Set([...before.keys(), ...local.keys(), ...sent.keys()])) {
      const mine = local.get(id);
      const theirs = remote.get(id);
      if (sent.has(id) && !sameItem(theirs, before.get(id))) sentItemChanged = true;
      if (sameItem(mine, theirs)) continue;
      // A lost reply can be acknowledged by the next read. Edits (even an undo)
      // made after sending must be compared to the value that actually landed.
      const acknowledged = !rejected && sent.has(id) && sameItem(sent.get(id), theirs);
      const previous = acknowledged ? sent.get(id) : before.get(id);
      const pendingUndo = sent.has(id) && !sameItem(mine, sent.get(id));
      const unresolved = blocked.has(`${collection}:${id}`);
      if (!unresolved && !pendingUndo && sameItem(mine, previous)) continue;
      if (unresolved || !sameItem(theirs, previous)) conflicts.push({ collection, id });
      else if (sent.has(id) && !acknowledged) uncertain.push({ collection, id });
      if (mine) remote.set(id, mine);
      else remote.delete(id);
    }
    planner[collection] = [...remote.values()];
  }
  // After two revisions a lost write may have landed and then been undone. A
  // rejection with no visible changed key can likewise hide a tombstone.
  if (uncertain.length && (rejected ? !sentItemChanged : data.revision - record.base.revision > 1)) conflicts.push(...uncertain);
  return { ...record, planner, base, conflicts, sending: [] };
}

export function mergeUnownedPlanner(planner, legacy) {
  const result = { ...planner };
  const taskIds = new Map();
  for (const collection of COLLECTIONS) {
    const items = index(planner[collection]);
    for (const source of legacy[collection]) {
      const item = { ...source };
      const created = Date.parse(item.createdAt);
      item.createdAt = new Date(Number.isFinite(created) ? created : Date.now()).toISOString();
      if (collection === 'notes') item.promotedTaskId = taskIds.get(source.promotedTaskId) || '';
      if (!ITEM_ID.test(item.id) || (items.has(item.id) && !sameItem(items.get(item.id), item))) {
        do { item.id = createItemId(collection); } while (items.has(item.id));
      }
      if (collection === 'tasks') taskIds.set(source.id, item.id);
      items.set(item.id, item);
    }
    result[collection] = [...items.values()];
  }
  return result;
}

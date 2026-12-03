// Editors own their drafts. Only ask mounted editors, including those on hidden tabs.
const readers = new WeakMap();
const saveDecisions = new WeakMap();

// A queued save may run if the editor stays open, including after a failed navigation.
export function pauseDraftSaves(documentRef) {
  const { promise, resolve } = Promise.withResolvers();
  saveDecisions.set(documentRef, promise);
  return keepEditing => {
    if (keepEditing) saveDecisions.delete(documentRef);
    resolve(keepEditing);
  };
}

export function draftSaveDecision(documentRef) {
  return saveDecisions.get(documentRef);
}

export function trackUnsavedChanges(element, readLabels) {
  if (!element?.dataset) return;
  element.dataset.draftSource = '';
  readers.set(element, readLabels);
}

export function trackUnsavedItem(element, label, hasChanges) {
  trackUnsavedChanges(element, () => hasChanges() ? [label] : []);
}

export function listUnsavedChanges(documentRef) {
  const labels = new Set();
  for (const element of documentRef.querySelectorAll('[data-draft-source]')) {
    for (const label of readers.get(element)?.() ?? []) labels.add(label);
  }
  return [...labels];
}

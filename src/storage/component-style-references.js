'use strict';

function collectStyleReferences(value, references = new Set()) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/g)) references.add(match[0]);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (key !== 'text' || value.type !== 'text') collectStyleReferences(entry, references);
    }
  }
  return references;
}

const visiblePackage = pack => !pack.removed && pack.styles.some(style => !style.removed);

function retainedPackageIds(packages, references, inUse = () => false) {
  const retained = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const pack of packages) {
      if (retained.has(pack.id) || !(visiblePackage(pack) || inUse(pack) || references.has(pack.id)
        || pack.styles.some(style => references.has(style.id)))) continue;
      retained.add(pack.id);
      collectStyleReferences(pack.styles, references);
      changed = true;
    }
  }
  return retained;
}

module.exports = { collectStyleReferences, visiblePackage, retainedPackageIds };

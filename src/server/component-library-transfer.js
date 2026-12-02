'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createComponentStyleStore, suitePackageIds } = require('../storage/component-style-store');
const { beginStyleFileUse, endStyleFileUse, listStyleFiles } = require('../storage/component-style-files');
const { receiveMedia, identifyMedia } = require('./component-media-files');
const { checkReferences } = require('./component-web-library');
const { MAX_BACKUP_BYTES, MAX_BACKUP_FILES, invalidBackup, backupFileName, encodeBackup, extractBackup } = require('./component-library-archive');
const { transferId, mapConfigReferences, backupDependencies, portableDocuments, validateBackupManifest, checkBackupDocumentCount } = require('./component-library-transfer-contract');

function createComponentLibraryTransfer({ dataDir, scenes }) {
  const store = createComponentStyleStore(dataDir);
  const capture = (includeDocuments = false) => {
    if (!scenes?.captureBackup || !scenes?.restoreBackup) throw Object.assign(new Error('场景尚未准备完成，请稍后重试。'), { statusCode: 503 });
    return scenes.captureBackup({ includeDocuments });
  };
  async function validateFiles(manifest, directory, authorize) {
    listStyleFiles(directory);
    const files = [];
    for (const file of manifest.files) {
      const name = backupFileName(file.name);
      const filename = path.join(directory, name);
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.bytes) throw invalidBackup();
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(filename)) { authorize(); hash.update(bytes); }
      const digest = hash.digest('hex');
      files.push({ name, bytes: stat.size, sha256: digest });
      if (name.includes('/web/')) {
        if (/\.(html?|css|m?js|json)$/i.test(name) && stat.size > 4 * 1024 * 1024) throw invalidBackup();
      } else {
        if (name.startsWith('images/') && stat.size > 5 * 1024 * 1024) throw invalidBackup();
        await identifyMedia(filename, path.extname(name), { packageResource: !name.startsWith('images/') });
        if (name.startsWith('packages/') && path.basename(name).split('.')[0] !== digest) throw invalidBackup();
      }
    }
    validateBackupManifest(manifest, files);
    const dependencies = backupDependencies(manifest.documents);
    for (const pack of manifest.packages) dependencies.include(pack);
    const available = new Set(files.map(file => file.name));
    for (const name of dependencies.files) if (!available.has(name)) throw invalidBackup('备份缺少场景或样式所需的配套文件。');
    for (const pack of manifest.packages) {
      for (const style of pack.styles) {
        const url = style.config.cssStyle?.src || (style.type === 'browser' ? style.config.url : '');
        if (url) {
          const prefix = `/component-web/${pack.id}/`;
          if (!url.startsWith(prefix)) throw invalidBackup();
          checkReferences(path.join(directory, 'packages', pack.id, 'web'), decodeURIComponent(url.slice(prefix.length)));
        }
      }
    }
    const packageIds = new Set(manifest.packages.map(pack => pack.id));
    if (files.some(file => file.name.startsWith('packages/') && !packageIds.has(file.name.split('/')[1]))) throw invalidBackup();
  }

  return {
    async *backup(authorize) {
      const session = capture(true); authorize();
      checkBackupDocumentCount(session.documents);
      const portable = portableDocuments(session.documents);
      const index = store.read();
      const dependencies = backupDependencies(portable.documents);
      const selected = new Set();
      for (let changed = true; changed;) {
        changed = false;
        for (const pack of index.packages) if (!selected.has(pack.id)
          && (!pack.removed && pack.styles.some(style => !style.removed) || dependencies.uses(pack))) {
          selected.add(pack.id); dependencies.include(pack); changed = true;
        }
      }
      const suites = suitePackageIds(index.packages);
      const packages = index.packages.filter(pack => selected.has(pack.id)).map(({ restorePending, ...pack }) =>
        suites.has(pack.packageId) ? { ...pack, isSuite: true } : pack);
      const files = [];
      for (const pack of packages) {
        for (const file of listStyleFiles(store.directory(pack.id))) if (file.name !== 'package.json') {
          files.push({ name: backupFileName(`packages/${pack.id}/${file.name}`), file: file.file });
        }
      }
      for (const name of dependencies.files) if (name.startsWith('images/')) {
        const root = path.join(path.resolve(dataDir), 'scene-text-images');
        if (fs.lstatSync(root).isSymbolicLink()) throw invalidBackup();
        const file = path.join(root, name.slice('images/'.length));
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw invalidBackup();
        files.push({ name, file });
      }
      if (files.length >= MAX_BACKUP_FILES) throw invalidBackup('备份文件数量过多，请减少素材后重试。');
      const available = new Set(files.map(file => file.name));
      for (const required of dependencies.files) if (!available.has(required)) throw invalidBackup('有配套素材缺失，请先重新导入原安装包。');
      const heldFiles = [...selected].map(id => store.directory(id));
      heldFiles.push(...files.filter(file => file.name.startsWith('images/')).map(file => file.file));
      for (const file of heldFiles) beginStyleFileUse(file);
      try {
        yield* encodeBackup(files, { format: 'lira-component-library-backup', version: 1, packages, ...portable }, () => { authorize(); session.assertCurrent(); });
      } finally { for (const file of heldFiles) endStyleFileUse(file); }
    },

    async inspect(stream, authorize) {
      const session = capture();
      const id = randomUUID(); const directory = store.directory(id, true);
      store.beginPending(id); let complete = false;
      try {
        fs.mkdirSync(directory, { recursive: true });
        const archive = path.join(directory, 'backup.zip');
        const upload = await receiveMedia(stream, archive, MAX_BACKUP_BYTES);
        const check = () => { authorize(); session.assertCurrent(); };
        const { manifest, files } = await extractBackup(archive, directory, check);
        validateBackupManifest(manifest, files);
        await validateFiles(manifest, directory, check); check();
        fs.unlinkSync(archive);
        fs.writeFileSync(path.join(directory, 'restore.json'), JSON.stringify({ manifest, digest: upload.digest, binding: session.binding, scopeKey: session.scopeKey }), { flag: 'wx', mode: 0o600 });
        complete = true;
        return { id, packages: manifest.packages.length, scenes: manifest.documents.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0), warnings: manifest.warnings };
      } finally { store.endPending(id); if (!complete) store.removePending(id); }
    },

    async restore(id, authorize) {
      const session = capture(); const directory = store.directory(id, true);
      store.beginPending(id);
      const staged = [];
      try {
        listStyleFiles(directory);
        const { manifest, digest, binding, scopeKey } = JSON.parse(fs.readFileSync(path.join(directory, 'restore.json'), 'utf8'));
        if (binding !== session.binding || scopeKey !== session.scopeKey) throw Object.assign(new Error('账号状态已变化，请重新选择备份。'), { statusCode: 409 });
        const check = () => { authorize(); session.assertCurrent(); };
        await validateFiles(manifest, directory, check); check();
        const identities = { package: new Map(), style: new Map(), image: new Map() };
        const mapId = (kind, previous) => identities[kind].get(previous) ?? previous;
        for (const pack of manifest.packages) {
          identities.package.set(pack.id, transferId(digest, 'package', pack.id));
          for (const style of pack.styles) identities.style.set(style.id, transferId(digest, 'style', style.id));
        }
        for (const file of manifest.files) if (file.name.startsWith('images/')) {
          const previous = path.parse(file.name).name;
          identities.image.set(previous, transferId(digest, 'image', previous));
        }
        const packs = manifest.packages.map(pack => ({ ...pack, id: mapId('package', pack.id), name: `${pack.name.slice(0, 75)}（备份）`,
          styles: pack.styles.map(style => ({ ...style, id: mapId('style', style.id), config: mapConfigReferences(style.type, style.config, mapId) })),
          ...(pack.packageId ? { packageId: `backup.${transferId(digest, 'identity', pack.packageId)}` } : {}) }));
        for (const pack of packs) {
          store.beginPending(pack.id); staged.push(pack.id); store.stage(pack);
        }
        for (const file of manifest.files) {
          const parts = file.name.split('/');
          const target = parts[0] === 'packages' ? path.join(store.directory(mapId('package', parts[1]), true), ...parts.slice(2))
            : path.join(path.resolve(dataDir), 'scene-text-images', mapId('image', path.parse(parts[1]).name) + path.extname(parts[1]));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          if (!fs.existsSync(target)) fs.copyFileSync(path.join(directory, file.name), target, fs.constants.COPYFILE_EXCL);
          else if (createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== file.sha256) throw invalidBackup('已有备份素材与文件内容不符，未覆盖原文件。');
        }
        const documents = manifest.documents.map(({ kind, document }) => ({ ...document,
          id: transferId(digest, scopeKey, kind, document.id),
          items: document.items.map(item => ({ ...item, id: transferId(digest, scopeKey, kind, document.id, item.id),
            appearance: item.appearance.mode === 'independent' ? { ...item.appearance,
              config: mapConfigReferences(item.type, item.appearance.config, mapId) } : item.appearance })) }));
        check();
        const result = store.restorePackages(packs, () => scenes.restoreBackup(documents, binding, manifest.documents.map(entry => entry.kind)));
        store.removePending(id);
        return { ...result, packages: packs.length, warnings: manifest.warnings };
      } finally {
        store.endPending(id);
        for (const packId of staged) { store.endPending(packId); store.removePending(packId); }
      }
    },
  };
}

module.exports = { createComponentLibraryTransfer };

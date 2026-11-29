const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Demanda = require('../models/Demanda');
const {
    isSafeSegment,
    legacyFriendlyEvidenceDirName,
    resolveEvidenceFile,
    resolveEvidenceSubdir,
    stableEvidenceDirName
} = require('../utils/evidencePath');

const statAndHashFile = async (filePath) => {
    const stat = await fs.promises.stat(filePath); // eslint-disable-line security/detect-non-literal-fs-filename
    if (!stat.isFile()) return null;

    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath); // eslint-disable-line security/detect-non-literal-fs-filename
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', resolve);
    });
    return { size: stat.size, sha256: hash.digest('hex') };
};

const safeStatAndHash = async (filePath) => {
    try {
        return await statAndHashFile(filePath);
    } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
    }
};

const listDiskFiles = async (evidenceBaseDir) => {
    const files = [];
    let rootEntries;
    try {
        rootEntries = await fs.promises.readdir(evidenceBaseDir, { withFileTypes: true }); // eslint-disable-line security/detect-non-literal-fs-filename
    } catch (err) {
        if (err && err.code === 'ENOENT') return files;
        throw err;
    }

    for (const entry of rootEntries) {
        if (!isSafeSegment(entry.name)) continue;
        if (entry.isFile()) {
            const fullPath = resolveEvidenceFile(evidenceBaseDir, entry.name);
            const info = fullPath && await safeStatAndHash(fullPath);
            if (info) files.push({ dir: '', filename: entry.name, relativePath: entry.name, ...info });
            continue;
        }
        if (!entry.isDirectory()) continue;

        const subdir = resolveEvidenceSubdir(evidenceBaseDir, entry.name);
        if (!subdir) continue;
        const children = await fs.promises.readdir(subdir, { withFileTypes: true }); // eslint-disable-line security/detect-non-literal-fs-filename
        for (const child of children) {
            if (!child.isFile() || !isSafeSegment(child.name)) continue;
            const fullPath = resolveEvidenceFile(subdir, child.name);
            const info = fullPath && await safeStatAndHash(fullPath);
            if (info) {
                files.push({
                    dir: entry.name,
                    filename: child.name,
                    relativePath: path.join(entry.name, child.name),
                    ...info
                });
            }
        }
    }

    return files;
};

const buildEvidenceInventory = async ({ evidenceBaseDir, manifest = null, DemandaModel = Demanda }) => {
    if (!evidenceBaseDir || typeof evidenceBaseDir !== 'string') {
        throw new Error('Diretório base de evidências é obrigatório.');
    }

    const demandas = await DemandaModel.find({}, 'demandaId nome evidences').lean();
    const legacyDirOwners = new Map();
    const fileOwners = new Map();
    const pendingEntries = [];
    const collisions = [];

    for (const demanda of demandas) {
        const demandaId = stableEvidenceDirName(demanda);
        const legacyDir = legacyFriendlyEvidenceDirName(demanda);
        if (legacyDir && demandaId) {
            if (!legacyDirOwners.has(legacyDir)) legacyDirOwners.set(legacyDir, []);
            legacyDirOwners.get(legacyDir).push(demandaId);
        }

        const evidences = Array.isArray(demanda.evidences) ? demanda.evidences : [];
        for (const evidence of evidences) {
            const evidenceId = evidence && evidence._id ? String(evidence._id) : null;
            const filename = evidence && typeof evidence.filename === 'string' ? evidence.filename : '';
            const recordedStorageDir = evidence && typeof evidence.storageDir === 'string' && evidence.storageDir !== ''
                ? evidence.storageDir
                : null;

            pendingEntries.push({
                demanda,
                demandaId,
                legacyDir,
                evidence,
                evidenceId,
                filename,
                recordedStorageDir
            });
        }
    }

    for (const [directory, owners] of legacyDirOwners.entries()) {
        if (owners.length > 1) {
            collisions.push({ type: 'shared_directory', directory, demandaIds: [...owners].sort() });
        }
    }

    const located = [];
    for (const entry of pendingEntries) {
        const { demandaId, legacyDir, evidence, evidenceId, filename, recordedStorageDir } = entry;
        const invalidStorage = recordedStorageDir !== null && !isSafeSegment(recordedStorageDir);
        if (!demandaId || !isSafeSegment(filename) || invalidStorage) {
            located.push({ ...entry, status: 'invalid_path', sourceDir: null, targetDir: demandaId, fileInfo: null });
            continue;
        }

        const targetSubdir = resolveEvidenceSubdir(evidenceBaseDir, demandaId);
        const targetFile = targetSubdir && resolveEvidenceFile(targetSubdir, filename);
        const targetInfo = targetFile ? await safeStatAndHash(targetFile) : null;

        const recordedSubdir = recordedStorageDir ? resolveEvidenceSubdir(evidenceBaseDir, recordedStorageDir) : null;
        const recordedFile = recordedSubdir && resolveEvidenceFile(recordedSubdir, filename);
        const recordedInfo = recordedStorageDir && recordedStorageDir !== demandaId && recordedFile
            ? await safeStatAndHash(recordedFile)
            : null;

        const legacySubdir = legacyDir && legacyDir !== demandaId && legacyDir !== recordedStorageDir
            ? resolveEvidenceSubdir(evidenceBaseDir, legacyDir)
            : null;
        const legacyFile = legacySubdir && resolveEvidenceFile(legacySubdir, filename);
        const legacyInfo = legacyFile ? await safeStatAndHash(legacyFile) : null;

        let activeDir = null;
        let activeInfo = null;
        let hashConflict = false;

        if (recordedStorageDir) {
            if (recordedStorageDir === demandaId) {
                activeDir = targetInfo ? demandaId : null;
                activeInfo = targetInfo;
            } else {
                activeDir = recordedInfo ? recordedStorageDir : null;
                activeInfo = recordedInfo;
                if (recordedInfo && targetInfo && recordedInfo.sha256 !== targetInfo.sha256) {
                    hashConflict = true;
                }
            }
        } else if (targetInfo && legacyInfo) {
            if (targetInfo.sha256 !== legacyInfo.sha256) {
                hashConflict = true;
            } else {
                activeDir = demandaId;
                activeInfo = targetInfo;
            }
        } else if (targetInfo) {
            activeDir = demandaId;
            activeInfo = targetInfo;
        } else if (legacyInfo) {
            activeDir = legacyDir;
            activeInfo = legacyInfo;
        }

        if (activeDir) {
            const key = `${activeDir}/${filename}`;
            if (!fileOwners.has(key)) fileOwners.set(key, new Set());
            fileOwners.get(key).add(demandaId);
        }

        located.push({
            demandaId,
            evidenceId,
            filename,
            expectedSize: typeof evidence.size === 'number' ? evidence.size : null,
            recordedStorageDir,
            legacyDir,
            targetDir: demandaId,
            sourceDir: activeDir,
            fileInfo: activeInfo,
            targetInfo,
            legacyInfo,
            hashConflict
        });
    }

    const sharedFileKeys = new Set();
    for (const [key, owners] of fileOwners.entries()) {
        if (owners.size > 1) {
            sharedFileKeys.add(key);
            const sep = key.indexOf('/');
            collisions.push({
                type: 'shared_file',
                directory: key.slice(0, sep),
                filename: key.slice(sep + 1),
                demandaIds: [...owners].sort()
            });
        }
    }

    const items = [];
    const missing = [];
    const referencedPaths = new Set();
    const retainedLegacyMap = new Map();

    for (const loc of located) {
        if (loc.status === 'invalid_path') {
            items.push({
                demandaId: loc.demandaId,
                evidenceId: loc.evidenceId,
                filename: loc.filename,
                recordedStorageDir: loc.recordedStorageDir,
                sourceDir: null,
                targetDir: loc.targetDir,
                status: 'invalid_path',
                expectedSize: loc.expectedSize,
                size: null,
                sha256: null
            });
            continue;
        }

        if (loc.hashConflict) {
            collisions.push({
                type: 'hash_conflict',
                demandaId: loc.demandaId,
                evidenceId: loc.evidenceId,
                directory: loc.targetDir,
                filename: loc.filename
            });
            referencedPaths.add(path.join(loc.targetDir, loc.filename));
            if (loc.legacyDir) referencedPaths.add(path.join(loc.legacyDir, loc.filename));
            if (loc.recordedStorageDir) referencedPaths.add(path.join(loc.recordedStorageDir, loc.filename));
            items.push({
                demandaId: loc.demandaId,
                evidenceId: loc.evidenceId,
                filename: loc.filename,
                recordedStorageDir: loc.recordedStorageDir,
                sourceDir: loc.sourceDir,
                targetDir: loc.targetDir,
                status: 'collision',
                expectedSize: loc.expectedSize,
                size: loc.fileInfo ? loc.fileInfo.size : null,
                sha256: loc.fileInfo ? loc.fileInfo.sha256 : null
            });
            continue;
        }

        if (!loc.sourceDir || !loc.fileInfo) {
            const missingEntry = {
                demandaId: loc.demandaId,
                evidenceId: loc.evidenceId,
                filename: loc.filename,
                recordedStorageDir: loc.recordedStorageDir,
                sourceDir: null,
                targetDir: loc.targetDir,
                status: 'missing',
                expectedSize: loc.expectedSize,
                size: null,
                sha256: null
            };
            items.push(missingEntry);
            missing.push(missingEntry);
            continue;
        }

        const key = `${loc.sourceDir}/${loc.filename}`;
        referencedPaths.add(path.join(loc.sourceDir, loc.filename));

        if (loc.legacyDir && loc.legacyInfo && loc.sourceDir === loc.targetDir && loc.legacyInfo.sha256 === loc.fileInfo.sha256) {
            retainedLegacyMap.set(path.join(loc.legacyDir, loc.filename), loc.fileInfo.sha256);
        }

        let status = 'ready';
        if (sharedFileKeys.has(key)) {
            status = 'collision';
        } else if (loc.recordedStorageDir === loc.targetDir && loc.sourceDir === loc.targetDir) {
            status = 'migrated';
        }

        items.push({
            demandaId: loc.demandaId,
            evidenceId: loc.evidenceId,
            filename: loc.filename,
            recordedStorageDir: loc.recordedStorageDir,
            sourceDir: loc.sourceDir,
            targetDir: loc.targetDir,
            status,
            expectedSize: loc.expectedSize,
            size: loc.fileInfo.size,
            sha256: loc.fileInfo.sha256
        });
    }

    const diskFiles = await listDiskFiles(evidenceBaseDir);
    if (manifest && Array.isArray(manifest.entries)) {
        for (const entry of manifest.entries) {
            if (entry && entry.sourceDir && entry.filename && entry.sha256 && entry.sourceDir !== entry.targetDir) {
                retainedLegacyMap.set(path.join(entry.sourceDir, entry.filename), entry.sha256);
            }
        }
    }
    const orphans = [];
    const retainedLegacy = [];

    for (const file of diskFiles) {
        if (referencedPaths.has(file.relativePath)) continue;
        if (retainedLegacyMap.get(file.relativePath) === file.sha256) {
            retainedLegacy.push({ relativePath: file.relativePath, size: file.size, sha256: file.sha256 });
            continue;
        }
        orphans.push({ relativePath: file.relativePath, size: file.size, sha256: file.sha256 });
    }

    const summary = {
        demandas: demandas.length,
        evidences: items.length,
        migrated: items.filter((i) => i.status === 'migrated').length,
        ready: items.filter((i) => i.status === 'ready').length,
        collisions: items.filter((i) => i.status === 'collision').length,
        missing: missing.length,
        invalidPaths: items.filter((i) => i.status === 'invalid_path').length,
        orphans: orphans.length,
        retainedLegacy: retainedLegacy.length
    };

    return { summary, items, collisions, missing, orphans, retainedLegacy };
};

const writeJsonAtomic = async (filePath, data) => {
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
    const tmpPath = `${filePath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8'); // eslint-disable-line security/detect-non-literal-fs-filename
    await fs.promises.rename(tmpPath, filePath); // eslint-disable-line security/detect-non-literal-fs-filename
};

const loadManifest = async (manifestPath) => {
    if (!manifestPath) return { version: 1, entries: [] };
    try {
        const raw = await fs.promises.readFile(manifestPath, 'utf8'); // eslint-disable-line security/detect-non-literal-fs-filename
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.entries)) return parsed;
    } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
    }
    return { version: 1, entries: [] };
};

const copyFileVerified = async (sourcePath, targetSubdir, filename, expectedHash, expectedSize) => {
    await fs.promises.mkdir(targetSubdir, { recursive: true }); // eslint-disable-line security/detect-non-literal-fs-filename
    const targetPath = resolveEvidenceFile(targetSubdir, filename);
    if (!targetPath) throw new Error('Destino de evidência inválido.');

    const tmpName = `.migrating-${crypto.randomBytes(6).toString('hex')}-${filename}`;
    const tmpPath = resolveEvidenceFile(targetSubdir, tmpName);
    if (!tmpPath) throw new Error('Arquivo temporário de migração inválido.');

    try {
        await fs.promises.copyFile(sourcePath, tmpPath);
        const copied = await statAndHashFile(tmpPath);
        if (!copied || copied.sha256 !== expectedHash || copied.size !== expectedSize) {
            throw new Error('Verificação de integridade falhou após cópia.');
        }
        await fs.promises.rename(tmpPath, targetPath); // eslint-disable-line security/detect-non-literal-fs-filename
    } catch (err) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        throw err;
    }
};

const migrateEvidences = async ({
    evidenceBaseDir,
    manifestPath = null,
    dryRun = false,
    DemandaModel = Demanda
}) => {
    const inventory = await buildEvidenceInventory({ evidenceBaseDir, DemandaModel });
    const skipped = inventory.items.filter((item) => item.status !== 'ready' && item.status !== 'migrated');

    if (dryRun) {
        return { dryRun: true, inventory, migrated: [], skipped, manifest: null };
    }

    const manifest = await loadManifest(manifestPath);
    const migrated = [];

    for (const item of inventory.items) {
        if (item.status !== 'ready') continue;

        const sourceSubdir = resolveEvidenceSubdir(evidenceBaseDir, item.sourceDir);
        const sourcePath = sourceSubdir && resolveEvidenceFile(sourceSubdir, item.filename);
        const targetSubdir = resolveEvidenceSubdir(evidenceBaseDir, item.targetDir);
        const targetPath = targetSubdir && resolveEvidenceFile(targetSubdir, item.filename);
        if (!sourcePath || !targetPath) {
            skipped.push({ ...item, status: 'invalid_path' });
            continue;
        }

        let copiedTarget = false;
        if (item.sourceDir !== item.targetDir) {
            const existingTarget = await safeStatAndHash(targetPath);
            if (existingTarget) {
                if (existingTarget.sha256 !== item.sha256) {
                    skipped.push({ ...item, status: 'collision', reason: 'hash_conflict' });
                    continue;
                }
            } else {
                await copyFileVerified(sourcePath, targetSubdir, item.filename, item.sha256, item.size);
                copiedTarget = true;
            }
        }

        const entry = {
            demandaId: item.demandaId,
            evidenceId: item.evidenceId,
            filename: item.filename,
            previousStorageDir: item.recordedStorageDir,
            sourceDir: item.sourceDir,
            targetDir: item.targetDir,
            sha256: item.sha256,
            size: item.size,
            copiedTarget
        };

        const alreadyRecorded = manifest.entries.some(
            (e) => e.demandaId === entry.demandaId && e.evidenceId === entry.evidenceId
        );
        if (!alreadyRecorded) {
            manifest.entries.push(entry);
            if (manifestPath) {
                await writeJsonAtomic(manifestPath, manifest);
            }
        }

        await DemandaModel.updateOne(
            { _id: item.demandaId, 'evidences._id': item.evidenceId },
            { $set: { 'evidences.$.storageDir': item.targetDir } }
        );

        migrated.push(entry);
    }

    if (manifestPath) {
        await writeJsonAtomic(manifestPath, manifest);
    }

    return { dryRun: false, inventory, migrated, skipped, manifest };
};

const rollbackEvidenceMigration = async ({
    evidenceBaseDir,
    manifest = null,
    manifestPath = null,
    DemandaModel = Demanda
}) => {
    const loaded = manifest || (manifestPath ? await loadManifest(manifestPath) : null);
    if (!loaded || !Array.isArray(loaded.entries)) {
        throw new Error('Manifesto de migração ausente ou inválido.');
    }

    const restored = [];
    const errors = [];

    for (const entry of [...loaded.entries].reverse()) {
        const sourceSubdir = resolveEvidenceSubdir(evidenceBaseDir, entry.sourceDir);
        const sourcePath = sourceSubdir && resolveEvidenceFile(sourceSubdir, entry.filename);
        const targetSubdir = resolveEvidenceSubdir(evidenceBaseDir, entry.targetDir);
        const targetPath = targetSubdir && resolveEvidenceFile(targetSubdir, entry.filename);

        if (!sourcePath || !targetPath) {
            errors.push({ demandaId: entry.demandaId, evidenceId: entry.evidenceId, reason: 'invalid_path' });
            continue;
        }

        let sourceInfo = await safeStatAndHash(sourcePath);
        if (!sourceInfo && entry.sourceDir !== entry.targetDir) {
            const targetInfo = await safeStatAndHash(targetPath);
            if (targetInfo && targetInfo.sha256 === entry.sha256) {
                await copyFileVerified(targetPath, sourceSubdir, entry.filename, entry.sha256, entry.size);
                sourceInfo = await safeStatAndHash(sourcePath);
            }
        }

        if (!sourceInfo || sourceInfo.sha256 !== entry.sha256) {
            errors.push({ demandaId: entry.demandaId, evidenceId: entry.evidenceId, reason: 'source_integrity_mismatch' });
            continue;
        }

        const update = entry.previousStorageDir
            ? { $set: { 'evidences.$.storageDir': entry.previousStorageDir } }
            : { $unset: { 'evidences.$.storageDir': '' } };

        await DemandaModel.updateOne(
            { _id: entry.demandaId, 'evidences._id': entry.evidenceId },
            update
        );

        if (entry.copiedTarget && entry.targetDir !== entry.sourceDir) {
            try {
                await fs.promises.unlink(targetPath); // eslint-disable-line security/detect-non-literal-fs-filename
            } catch (err) {
                if (!err || err.code !== 'ENOENT') {
                    errors.push({ demandaId: entry.demandaId, evidenceId: entry.evidenceId, reason: err.code || 'FS_ERROR' });
                    continue;
                }
            }
            try {
                await fs.promises.rmdir(targetSubdir); // eslint-disable-line security/detect-non-literal-fs-filename
            } catch (err) {
                if (!err || !['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) {
                    errors.push({ demandaId: entry.demandaId, evidenceId: entry.evidenceId, reason: err.code || 'FS_ERROR' });
                    continue;
                }
            }
        }

        restored.push(entry);
    }

    return { restored, errors };
};

const verifyEvidenceIntegrity = async ({ evidenceBaseDir, manifest = null, DemandaModel = Demanda }) => {
    const inventory = await buildEvidenceInventory({ evidenceBaseDir, manifest, DemandaModel });
    const invalidPaths = inventory.items.filter((i) => i.status === 'invalid_path');
    const sizeMismatches = [];
    const hashMismatches = [];

    const expectedByEvidence = new Map();
    if (manifest && Array.isArray(manifest.entries)) {
        for (const entry of manifest.entries) {
            expectedByEvidence.set(`${entry.demandaId}:${entry.evidenceId}`, entry);
        }
    }

    for (const item of inventory.items) {
        if (item.size !== null && item.expectedSize !== null && item.size !== item.expectedSize) {
            sizeMismatches.push({
                demandaId: item.demandaId,
                evidenceId: item.evidenceId,
                expectedSize: item.expectedSize,
                actualSize: item.size
            });
        }
        const manifestEntry = expectedByEvidence.get(`${item.demandaId}:${item.evidenceId}`);
        if (manifestEntry && item.sha256 !== manifestEntry.sha256) {
            hashMismatches.push({
                demandaId: item.demandaId,
                evidenceId: item.evidenceId,
                expectedSha256: manifestEntry.sha256,
                actualSha256: item.sha256
            });
        }
    }

    const blockingCollisions = inventory.collisions.filter((c) => c.type !== 'shared_directory');
    const ok = (
        inventory.missing.length === 0 &&
        invalidPaths.length === 0 &&
        sizeMismatches.length === 0 &&
        hashMismatches.length === 0 &&
        blockingCollisions.length === 0 &&
        inventory.orphans.length === 0
    );

    return {
        ok,
        checked: inventory.items.length,
        missing: inventory.missing,
        invalidPaths,
        sizeMismatches,
        hashMismatches,
        collisions: inventory.collisions,
        orphans: inventory.orphans
    };
};

module.exports = {
    buildEvidenceInventory,
    migrateEvidences,
    rollbackEvidenceMigration,
    verifyEvidenceIntegrity
};

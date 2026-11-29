const fs = require('fs');
const path = require('path');

const MONGO_ID_RE = /^[a-fA-F0-9]{24}$/;

const isSafeSegment = (segment) => (
    typeof segment === 'string' &&
    segment !== '' &&
    !segment.includes('\0') &&
    !segment.includes('\\') &&
    segment !== '.' &&
    segment !== '..' &&
    path.basename(segment) === segment
);

// Caminho de um arquivo de evidência dentro da pasta da demanda, ou null se o nome tentar sair dela.
const resolveEvidenceFile = (evidenceDir, filename) => {
    if (typeof evidenceDir !== 'string' || evidenceDir === '') return null;
    if (!isSafeSegment(filename)) return null;
    return path.join(evidenceDir, filename);
};

// Pasta imediata dentro da raiz de evidências, ou null se o segmento tentar sair da raiz.
const resolveEvidenceSubdir = (baseDir, relativeDir) => {
    if (typeof baseDir !== 'string' || baseDir === '') return null;
    if (!isSafeSegment(relativeDir)) return null;
    return path.join(baseDir, relativeDir);
};

const stableEvidenceDirName = (demanda) => {
    if (!demanda || !demanda._id) return null;
    const idStr = String(demanda._id);
    return MONGO_ID_RE.test(idStr) ? idStr : null;
};

const legacyFriendlyEvidenceDirName = (demanda) => {
    if (!demanda || !demanda.demandaId || !demanda.nome) return null;
    const safeFriendlyId = String(demanda.demandaId).replace(/[^a-zA-Z0-9]/g, '');
    const safeName = String(demanda.nome)
        .replace(/\0/g, '')
        .replace(/[^a-zA-Z0-9.\-_ \u00C0-\u00FF]/g, '')
        .trim()
        .replace(/\s+/g, '_');
    const friendly = `${safeFriendlyId}_${safeName}`;
    return isSafeSegment(friendly) ? friendly : null;
};

// Pastas candidatas de uma demanda/evidência: storageDir registrado (autoritativo), ObjectId estável e legado legível.
const candidateEvidenceDirsForDemanda = (demanda, evidence = null) => {
    if (evidence && typeof evidence.storageDir === 'string' && evidence.storageDir !== '') {
        return isSafeSegment(evidence.storageDir) ? [evidence.storageDir] : [];
    }

    const dirs = [];
    const add = (dir) => {
        if (dir && isSafeSegment(dir) && !dirs.includes(dir)) dirs.push(dir);
    };

    add(stableEvidenceDirName(demanda));
    if (!evidence && demanda && Array.isArray(demanda.evidences)) {
        for (const item of demanda.evidences) {
            if (item && typeof item.storageDir === 'string' && item.storageDir !== '') {
                add(item.storageDir);
            }
        }
    }
    add(legacyFriendlyEvidenceDirName(demanda));
    return dirs;
};

// Resolve o diretório físico existente para leitura/exclusão de uma evidência específica.
const resolveEvidenceDirForRead = (baseDir, demanda, evidence = null) => {
    if (!baseDir || !demanda) return null;

    if (evidence && typeof evidence.storageDir === 'string' && evidence.storageDir !== '') {
        return resolveEvidenceSubdir(baseDir, evidence.storageDir);
    }

    const candidates = candidateEvidenceDirsForDemanda(demanda, evidence);
    if (evidence && typeof evidence.filename === 'string' && evidence.filename !== '') {
        for (const relativeDir of candidates) {
            const subdir = resolveEvidenceSubdir(baseDir, relativeDir);
            const filePath = subdir && resolveEvidenceFile(subdir, evidence.filename);
            if (filePath && fs.existsSync(filePath)) { // eslint-disable-line security/detect-non-literal-fs-filename
                return subdir;
            }
        }
    } else {
        for (const relativeDir of candidates) {
            const subdir = resolveEvidenceSubdir(baseDir, relativeDir);
            if (subdir && fs.existsSync(subdir)) { // eslint-disable-line security/detect-non-literal-fs-filename
                return subdir;
            }
        }
    }

    const stable = stableEvidenceDirName(demanda);
    return stable ? resolveEvidenceSubdir(baseDir, stable) : null;
};

// Monta atualização atômica ($set + arrayFilters) para fixar storageDir só nos anexos legados sem reescrever o array.
const buildLegacyStorageDirPinUpdate = (baseDir, oldDemanda) => {
    if (!oldDemanda || !Array.isArray(oldDemanda.evidences) || oldDemanda.evidences.length === 0) {
        return null;
    }

    const stableDir = stableEvidenceDirName(oldDemanda);
    const legacyDir = legacyFriendlyEvidenceDirName(oldDemanda);
    const idsByDir = new Map();

    for (const ev of oldDemanda.evidences) {
        if (!ev || !ev._id || ev.storageDir) continue;

        let resolvedDir = null;
        if (baseDir && ev.filename) {
            for (const candidate of [stableDir, legacyDir]) {
                const subdir = candidate && resolveEvidenceSubdir(baseDir, candidate);
                const filePath = subdir && resolveEvidenceFile(subdir, ev.filename);
                if (filePath && fs.existsSync(filePath)) { // eslint-disable-line security/detect-non-literal-fs-filename
                    resolvedDir = candidate;
                    break;
                }
            }
        }

        const storageDir = resolvedDir || legacyDir || stableDir;
        if (!storageDir) continue;
        if (!idsByDir.has(storageDir)) idsByDir.set(storageDir, []);
        idsByDir.get(storageDir).push(ev._id);
    }

    if (idsByDir.size === 0) return null;

    const setFields = {};
    const arrayFilters = [];
    let index = 0;
    for (const [storageDir, evidenceIds] of idsByDir.entries()) {
        const alias = `legacyEv${index}`;
        index += 1;
        setFields[`evidences.$[${alias}].storageDir`] = storageDir;
        arrayFilters.push({
            [`${alias}._id`]: { $in: evidenceIds },
            [`${alias}.storageDir`]: { $in: [null, ''] },
        });
    }

    return { setFields, arrayFilters };
};

module.exports = {
    buildLegacyStorageDirPinUpdate,
    candidateEvidenceDirsForDemanda,
    isSafeSegment,
    legacyFriendlyEvidenceDirName,
    resolveEvidenceDirForRead,
    resolveEvidenceFile,
    resolveEvidenceSubdir,
    stableEvidenceDirName
};

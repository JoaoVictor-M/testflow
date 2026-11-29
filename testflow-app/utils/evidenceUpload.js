const fs = require('node:fs');
const path = require('node:path');

const MAX_EVIDENCE_FILE_SIZE = 50 * 1024 * 1024; // 50 MiB
const HEADER_INSPECT_BYTES = 8192;
const MAX_ZIP_EOCD_SEARCH = 65557;
const MAX_CENTRAL_DIR_BYTES = 2 * 1024 * 1024;

const FORMAT_SPECS = Object.freeze({
    '.png': {
        canonicalMime: 'image/png',
        allowedMimes: new Set(['image/png'])
    },
    '.jpg': {
        canonicalMime: 'image/jpeg',
        allowedMimes: new Set(['image/jpeg', 'image/jpg', 'image/pjpeg'])
    },
    '.jpeg': {
        canonicalMime: 'image/jpeg',
        allowedMimes: new Set(['image/jpeg', 'image/jpg', 'image/pjpeg'])
    },
    '.pdf': {
        canonicalMime: 'application/pdf',
        allowedMimes: new Set(['application/pdf'])
    },
    '.mp4': {
        canonicalMime: 'video/mp4',
        allowedMimes: new Set(['video/mp4', 'application/mp4'])
    },
    '.mkv': {
        canonicalMime: 'video/x-matroska',
        // Navegadores variam no MIME de .mkv; a aceitação real depende da assinatura EBML/Matroska.
        allowedMimes: new Set(['video/x-matroska', 'video/mkv', 'video/webm', 'application/octet-stream', ''])
    },
    '.mp3': {
        canonicalMime: 'audio/mpeg',
        allowedMimes: new Set(['audio/mpeg', 'audio/mp3'])
    },
    '.wav': {
        canonicalMime: 'audio/wav',
        allowedMimes: new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'])
    },
    '.doc': {
        canonicalMime: 'application/msword',
        allowedMimes: new Set(['application/msword'])
    },
    '.xlsx': {
        canonicalMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        allowedMimes: new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])
    },
    '.docx': {
        canonicalMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        allowedMimes: new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])
    },
    '.txt': {
        canonicalMime: 'text/plain',
        allowedMimes: new Set(['text/plain'])
    },
    '.log': {
        canonicalMime: 'text/plain',
        // Alguns navegadores enviam octet-stream ou vazio para .log; a validação verifica texto puro.
        allowedMimes: new Set(['text/plain', 'application/octet-stream', ''])
    },
    '.csv': {
        canonicalMime: 'text/csv',
        allowedMimes: new Set(['text/csv', 'text/plain', 'application/vnd.ms-excel'])
    }
});

const CANONICAL_MIMES = new Set(Object.values(FORMAT_SPECS).map((spec) => spec.canonicalMime));

const BINARY_SIGNATURES = [
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
    [0xff, 0xd8, 0xff],                               // JPEG
    [0x50, 0x4b, 0x03, 0x04],                         // ZIP
    [0x7f, 0x45, 0x4c, 0x46],                         // ELF
    [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], // OLE2
    [0x1a, 0x45, 0xdf, 0xa3]                          // EBML
];

const startsWithBytes = (buf, bytes) => {
    if (!buf || buf.length < bytes.length) return false;
    for (let i = 0; i < bytes.length; i += 1) {
        if (buf[i] !== bytes[i]) return false;
    }
    return true;
};

const hasControlChars = (str) => {
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
};

const normalizeMime = (mime) => String(mime || '').split(';')[0].trim().toLowerCase();

const validateUploadMetadata = (originalname, declaredMime) => {
    if (typeof originalname !== 'string' || originalname.length === 0) return { valid: false };
    if (hasControlChars(originalname) || originalname.includes('/') || originalname.includes('\\')) {
        return { valid: false };
    }

    const ext = path.extname(originalname).toLowerCase();
    const spec = FORMAT_SPECS[ext];
    if (!spec) return { valid: false };

    const stem = originalname.slice(0, originalname.length - ext.length);
    if (!stem.trim() || stem.startsWith('.') || stem.endsWith('.') || stem.includes('..')) {
        return { valid: false };
    }

    if (!spec.allowedMimes.has(normalizeMime(declaredMime))) {
        return { valid: false };
    }

    return { valid: true, ext, canonicalMime: spec.canonicalMime };
};

const buildStoredFilename = (originalname, uniqueSuffix) => {
    const ext = path.extname(originalname).toLowerCase();
    const stem = originalname.slice(0, originalname.length - ext.length);
    const cleanStem = stem
        .replace(/\0/g, '')
        .replace(/[^a-zA-Z0-9._-]/g, '')
        .replace(/\.{2,}/g, '.')
        .replace(/^\.+/, '')
        .replace(/\.+$/, '');
    const safeStem = cleanStem || 'arquivo';
    return `${uniqueSuffix}-${safeStem}${ext}`;
};

const isValidPlainText = (buf) => {
    if (!buf || buf.length === 0) return false;
    for (const signature of BINARY_SIGNATURES) {
        if (startsWithBytes(buf, signature)) return false;
    }
    for (let i = 0; i < buf.length; i += 1) {
        const byte = buf[i];
        if (byte === 0x00 || byte === 0x7f) return false;
        if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) {
            return false;
        }
    }
    return true;
};

const isValidPdf = (header) => {
    const offset = startsWithBytes(header, [0xef, 0xbb, 0xbf]) ? 3 : 0;
    return startsWithBytes(header.subarray(offset), [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
};

const isValidMp4 = (header) => {
    if (header.length < 12) return false;
    const boxSize = header.readUInt32BE(0);
    return (boxSize >= 8 || boxSize === 1) && header.subarray(4, 8).toString('ascii') === 'ftyp';
};

const isValidMkv = (header) => {
    if (!startsWithBytes(header, [0x1a, 0x45, 0xdf, 0xa3])) return false;
    const probe = header.subarray(0, Math.min(header.length, 512));
    return probe.includes(Buffer.from('matroska', 'ascii'));
};

const isValidMp3 = (header) => {
    if (startsWithBytes(header, [0x49, 0x44, 0x33])) return true; // ID3
    if (header.length < 2) return false;
    return header[0] === 0xff
        && (header[1] & 0xe0) === 0xe0
        && (header[1] & 0x18) !== 0x08
        && (header[1] & 0x06) !== 0x00;
};

const isValidWav = (header) =>
    header.length >= 12
    && header.subarray(0, 4).toString('ascii') === 'RIFF'
    && header.subarray(8, 12).toString('ascii') === 'WAVE';

async function hasOoxmlStructure(fh, fileSize, header, requiredPrefix) {
    if (!startsWithBytes(header, [0x50, 0x4b, 0x03, 0x04])) return false;
    if (fileSize < 22) return false;

    const tailSize = Math.min(fileSize, MAX_ZIP_EOCD_SEARCH);
    const tail = Buffer.alloc(tailSize);
    await fh.read(tail, 0, tailSize, fileSize - tailSize);

    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i -= 1) {
        if (tail.readUInt32LE(i) === 0x06054b50) {
            eocdPos = i;
            break;
        }
    }
    if (eocdPos < 0) return false;

    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (cdSize === 0 || cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > fileSize) {
        return false;
    }

    const cdBuf = Buffer.alloc(cdSize);
    await fh.read(cdBuf, 0, cdSize, cdOffset);

    let hasContentTypes = false;
    let hasRequiredEntry = false;
    let pos = 0;
    while (pos + 46 <= cdSize) {
        if (cdBuf.readUInt32LE(pos) !== 0x02014b50) return false;
        const nameLen = cdBuf.readUInt16LE(pos + 28);
        const extraLen = cdBuf.readUInt16LE(pos + 30);
        const commentLen = cdBuf.readUInt16LE(pos + 32);
        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > cdSize) return false;

        const entryName = cdBuf.subarray(nameStart, nameEnd).toString('utf8');
        if (entryName === '[Content_Types].xml') hasContentTypes = true;
        if (entryName.startsWith(requiredPrefix)) hasRequiredEntry = true;
        if (hasContentTypes && hasRequiredEntry) return true;

        pos = nameEnd + extraLen + commentLen;
    }

    return hasContentTypes && hasRequiredEntry;
}

async function inspectUploadedFile(filePath, ext) {
    const spec = FORMAT_SPECS[ext];
    if (!spec || typeof filePath !== 'string') return { valid: false, canonicalMime: null };

    const stat = await fs.promises.stat(filePath); // eslint-disable-line security/detect-non-literal-fs-filename
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_EVIDENCE_FILE_SIZE) {
        return { valid: false, canonicalMime: null };
    }

    const fh = await fs.promises.open(filePath, 'r'); // eslint-disable-line security/detect-non-literal-fs-filename
    try {
        const readSize = Math.min(stat.size, HEADER_INSPECT_BYTES);
        const buffer = Buffer.alloc(readSize);
        const { bytesRead } = await fh.read(buffer, 0, readSize, 0);
        const header = buffer.subarray(0, bytesRead);

        let valid = false;
        switch (ext) {
            case '.png':
                valid = startsWithBytes(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
                break;
            case '.jpg':
            case '.jpeg':
                valid = startsWithBytes(header, [0xff, 0xd8, 0xff]);
                break;
            case '.pdf':
                valid = isValidPdf(header);
                break;
            case '.mp4':
                valid = isValidMp4(header);
                break;
            case '.mkv':
                valid = isValidMkv(header);
                break;
            case '.mp3':
                valid = isValidMp3(header);
                break;
            case '.wav':
                valid = isValidWav(header);
                break;
            case '.doc':
                valid = startsWithBytes(header, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
                break;
            case '.xlsx':
                valid = await hasOoxmlStructure(fh, stat.size, header, 'xl/');
                break;
            case '.docx':
                valid = await hasOoxmlStructure(fh, stat.size, header, 'word/');
                break;
            case '.txt':
            case '.log':
            case '.csv':
                valid = isValidPlainText(header);
                break;
            default:
                valid = false;
        }

        return { valid, canonicalMime: valid ? spec.canonicalMime : null };
    } finally {
        await fh.close();
    }
}

const isAllowedCanonicalMime = (mime) => CANONICAL_MIMES.has(mime);

module.exports = {
    MAX_EVIDENCE_FILE_SIZE,
    buildStoredFilename,
    inspectUploadedFile,
    isAllowedCanonicalMime,
    validateUploadMetadata
};

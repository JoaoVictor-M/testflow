const fs = require('node:fs');
const path = require('node:path');
const SystemConfig = require('../models/SystemConfig');

const PLATFORM_ALLOWLIST_KEY = 'platform_allowlist';
const DEFAULT_ALLOWLIST_PATH = path.join(__dirname, '..', 'config', 'allowlist.json');
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_PLATFORMS = 100;
const MAX_NAME_LENGTH = 100;
const MAX_BASE_URL_LENGTH = 1000;
const MAX_LINK_LENGTH = 2048;

const createValidationError = (message, code = 'INVALID_PLATFORM_CATALOG') => {
    const error = new Error(message);
    error.code = code;
    return error;
};

const hasControlChars = (value) => {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
};

const hasUnsafePercentEncoding = (value) => {
    for (let i = 0; i < value.length; i += 1) {
        if (value[i] !== '%') continue;
        const hex = value.slice(i + 1, i + 3);
        if (hex.length !== 2 || !/^[0-9a-fA-F]{2}$/.test(hex)) return true;
        const byte = parseInt(hex, 16);
        if (byte <= 0x1f || byte === 0x7f || byte === 0x5c) return true;
        i += 2;
    }
    return false;
};

const extractRawPath = (rawUrl) => {
    const schemeEnd = rawUrl.indexOf('://');
    if (schemeEnd === -1) return '';
    const afterScheme = rawUrl.slice(schemeEnd + 3);
    const pathStart = afterScheme.indexOf('/');
    if (pathStart === -1) return '/';
    const rest = afterScheme.slice(pathStart);
    const endIdx = rest.search(/[?#]/);
    return endIdx === -1 ? rest : rest.slice(0, endIdx);
};

const isUnsafeSegment = (segment) => {
    if (segment === '.' || segment === '..') return true;
    let current = segment;
    for (let pass = 0; pass < 2; pass += 1) {
        let decoded;
        try {
            decoded = decodeURIComponent(current);
        } catch {
            return true;
        }
        if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || hasControlChars(decoded)) {
            return true;
        }
        if (decoded === current) break;
        current = decoded;
    }
    return false;
};

const hasUnsafePathSegments = (rawUrl, parsedPathname) => {
    const rawPath = extractRawPath(rawUrl);
    for (const segment of rawPath.split('/')) {
        if (isUnsafeSegment(segment)) return true;
    }
    for (const segment of parsedPathname.split('/')) {
        if (isUnsafeSegment(segment)) return true;
    }
    return false;
};

const parseStrictHttpUrl = (rawUrl, maxLength) => {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > maxLength) {
        return null;
    }
    if (rawUrl !== rawUrl.trim() || /\s/.test(rawUrl) || rawUrl.includes('\\') || hasControlChars(rawUrl)) {
        return null;
    }
    if (hasUnsafePercentEncoding(rawUrl)) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
        return null;
    }
    if (hasUnsafePathSegments(rawUrl, parsed.pathname)) {
        return null;
    }
    return parsed;
};

const validateAndNormalizeBaseUrl = (rawUrl) => {
    if (typeof rawUrl !== 'string') {
        throw createValidationError('Cada URL base deve ser um texto válido.', 'INVALID_PLATFORM_URL');
    }
    const trimmed = rawUrl.trim();
    const parsed = parseStrictHttpUrl(trimmed, MAX_BASE_URL_LENGTH);
    if (!parsed) {
        throw createValidationError('URL base inválida. Informe um endereço http:// ou https:// válido sem credenciais ou caminho inválido.', 'INVALID_PLATFORM_URL');
    }
    if (parsed.hash) {
        throw createValidationError('URL base não deve conter fragmento (#).', 'INVALID_PLATFORM_URL');
    }
    if (!parsed.search && !parsed.pathname.endsWith('/')) {
        parsed.pathname = `${parsed.pathname}/`;
    }
    return parsed.href;
};

const validateAndNormalizeCatalog = (rawCatalog) => {
    if (!rawCatalog || typeof rawCatalog !== 'object' || Array.isArray(rawCatalog)) {
        throw createValidationError('Formato inválido. Esperado um objeto JSON.');
    }
    const proto = Object.getPrototypeOf(rawCatalog);
    if (proto !== Object.prototype && proto !== null) {
        throw createValidationError('Formato inválido. Esperado um objeto JSON.');
    }
    const keys = Object.getOwnPropertyNames(rawCatalog);
    if (keys.length > MAX_PLATFORMS) {
        throw createValidationError(`O catálogo permite no máximo ${MAX_PLATFORMS} plataformas.`);
    }

    const seenNames = new Set();
    const platforms = [];
    const map = {};

    for (const rawKey of keys) {
        if (FORBIDDEN_KEYS.has(rawKey)) {
            throw createValidationError('Nome de plataforma inválido.');
        }
        const name = rawKey.trim();
        if (!name || name.length > MAX_NAME_LENGTH || hasControlChars(name)) {
            throw createValidationError('Nome de plataforma inválido.');
        }
        const canonicalName = name.toLowerCase();
        if (FORBIDDEN_KEYS.has(canonicalName)) {
            throw createValidationError('Nome de plataforma inválido.');
        }
        if (seenNames.has(canonicalName)) {
            throw createValidationError(`Plataforma duplicada: ${name}.`);
        }
        seenNames.add(canonicalName);

        const baseUrl = validateAndNormalizeBaseUrl(rawCatalog[rawKey]);
        platforms.push({ name, baseUrl });
        map[name] = baseUrl;
    }

    return { platforms, map };
};

const sortCatalogEntries = (catalogMap) => Object.entries(catalogMap)
    .map(([platform, rawBase]) => {
        const baseUrl = parseStrictHttpUrl(rawBase, MAX_BASE_URL_LENGTH);
        return baseUrl ? { platform, baseUrl } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
        const aHasSearch = a.baseUrl.search.length > 0 ? 1 : 0;
        const bHasSearch = b.baseUrl.search.length > 0 ? 1 : 0;
        if (aHasSearch !== bHasSearch) return bHasSearch - aHasSearch;
        const pathDiff = b.baseUrl.pathname.length - a.baseUrl.pathname.length;
        if (pathDiff !== 0) return pathDiff;
        return b.baseUrl.href.length - a.baseUrl.href.length;
    });

const matchesBaseUrl = (candidateUrl, baseUrl) => {
    if (candidateUrl.protocol !== baseUrl.protocol) return false;
    if (candidateUrl.hostname !== baseUrl.hostname) return false;
    if (candidateUrl.port !== baseUrl.port) return false;

    if (baseUrl.search) {
        if (candidateUrl.pathname !== baseUrl.pathname) return false;
        if (baseUrl.search.endsWith('=')) {
            if (!candidateUrl.search.startsWith(baseUrl.search)) return false;
            const value = candidateUrl.search.slice(baseUrl.search.length);
            return value.length > 0 && !value.startsWith('&') && !value.includes('&');
        }
        return candidateUrl.search.startsWith(`${baseUrl.search}&`) && candidateUrl.search.length > baseUrl.search.length + 1;
    }

    const basePathPrefix = baseUrl.pathname.endsWith('/') ? baseUrl.pathname : `${baseUrl.pathname}/`;
    if (!candidateUrl.pathname.startsWith(basePathPrefix)) return false;
    const pathRemainder = candidateUrl.pathname.slice(basePathPrefix.length);
    return pathRemainder.length > 0 || candidateUrl.search.length > 1;
};

const isUrlAuthorizedByCatalog = (rawCandidate, catalogMap) => {
    if (!catalogMap || typeof catalogMap !== 'object' || Array.isArray(catalogMap)) {
        return { allowed: false, reason: 'empty' };
    }
    const entries = sortCatalogEntries(catalogMap);
    if (entries.length === 0) {
        return { allowed: false, reason: 'empty' };
    }
    const candidateUrl = parseStrictHttpUrl(rawCandidate, MAX_LINK_LENGTH);
    if (!candidateUrl) {
        return { allowed: false, reason: 'invalid_url' };
    }

    for (const entry of entries) {
        if (matchesBaseUrl(candidateUrl, entry.baseUrl)) {
            return { allowed: true, normalizedUrl: candidateUrl.href, platform: entry.platform };
        }
    }
    return { allowed: false, reason: 'not_allowed' };
};

const catalogDocToMap = (doc) => {
    if (!doc || typeof doc !== 'object' || !doc.value || typeof doc.value !== 'object') {
        throw createValidationError('Configuração de catálogo de plataformas inválida no banco.', 'CORRUPT_PLATFORM_CATALOG');
    }
    if (Array.isArray(doc.value.platforms)) {
        const rawObj = {};
        for (const item of doc.value.platforms) {
            if (!item || typeof item.name !== 'string' || typeof item.baseUrl !== 'string') {
                throw createValidationError('Entrada de catálogo inválida no banco.', 'CORRUPT_PLATFORM_CATALOG');
            }
            rawObj[item.name] = item.baseUrl;
        }
        return validateAndNormalizeCatalog(rawObj).map;
    }
    return validateAndNormalizeCatalog(doc.value).map;
};

const getDefaultAllowlistPaths = () => {
    const configured = process.env.ALLOWLIST_PATH ? path.resolve(process.env.ALLOWLIST_PATH) : DEFAULT_ALLOWLIST_PATH;
    return configured === DEFAULT_ALLOWLIST_PATH ? [configured] : [configured, DEFAULT_ALLOWLIST_PATH];
};

const readLegacyAllowlistFile = async (allowlistPaths) => {
    const candidates = allowlistPaths || getDefaultAllowlistPaths();
    for (const candidate of candidates) {
        try {
            const raw = await fs.promises.readFile(candidate, 'utf8'); // eslint-disable-line security/detect-non-literal-fs-filename
            return JSON.parse(raw);
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw error;
        }
    }
    return null;
};

const getPlatformCatalog = async (opts = {}) => {
    const existing = await SystemConfig.findOne({ key: PLATFORM_ALLOWLIST_KEY }).lean();
    if (existing) {
        return catalogDocToMap(existing);
    }

    const legacyRaw = await readLegacyAllowlistFile(opts.allowlistPaths);
    if (legacyRaw === null) {
        return {};
    }

    const { platforms } = validateAndNormalizeCatalog(legacyRaw);
    try {
        const persisted = await SystemConfig.findOneAndUpdate(
            { key: PLATFORM_ALLOWLIST_KEY },
            {
                $setOnInsert: {
                    key: PLATFORM_ALLOWLIST_KEY,
                    value: { version: 1, platforms },
                    updatedAt: new Date(),
                },
            },
            { upsert: true, new: true }
        ).lean();
        return catalogDocToMap(persisted);
    } catch (error) {
        if (error?.code === 11000) {
            const concurrent = await SystemConfig.findOne({ key: PLATFORM_ALLOWLIST_KEY }).lean();
            return catalogDocToMap(concurrent);
        }
        throw error;
    }
};

const savePlatformCatalog = async (rawCatalog) => {
    const { platforms, map } = validateAndNormalizeCatalog(rawCatalog);
    const previousDoc = await SystemConfig.findOne({ key: PLATFORM_ALLOWLIST_KEY }).lean();
    let previousMap = {};
    if (previousDoc) {
        try {
            previousMap = catalogDocToMap(previousDoc);
        } catch {
            previousMap = {};
        }
    }

    const configDoc = await SystemConfig.findOneAndUpdate(
        { key: PLATFORM_ALLOWLIST_KEY },
        {
            $set: {
                value: { version: 1, platforms },
                updatedAt: new Date(),
            },
        },
        { upsert: true, new: true }
    ).lean();

    return { configDoc, previousMap, currentMap: map };
};

const validateAuthorizedLink = async (rawCandidate, opts = {}) => {
    try {
        const catalog = await getPlatformCatalog(opts);
        return isUrlAuthorizedByCatalog(rawCandidate, catalog);
    } catch {
        return { allowed: false, unavailable: true, reason: 'unavailable' };
    }
};

module.exports = {
    PLATFORM_ALLOWLIST_KEY,
    validateAndNormalizeBaseUrl,
    validateAndNormalizeCatalog,
    isUrlAuthorizedByCatalog,
    getPlatformCatalog,
    savePlatformCatalog,
    validateAuthorizedLink,
};

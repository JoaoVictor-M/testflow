const os = require('os');

const DEFAULT_PORT = 3000;
const DEFAULT_MONGO_URI = 'mongodb://mongodb-service:27017/testflow-db';
const DEFAULT_ALLOWED_MONGO_HOSTS = ['mongodb-service'];
const DEFAULT_FRONTEND_URL = 'https://localhost/testflow';
const DEFAULT_MAX_WORKERS = 2;
const DEFAULT_MONGO_MAX_POOL_SIZE = 10;
const DEFAULT_MONGO_SERVER_SELECTION_TIMEOUT_MS = 5000;
const DEFAULT_MONGO_SOCKET_TIMEOUT_MS = 30000;
const DEFAULT_MONGO_QUERY_MAX_TIME_MS = 10000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000;
const SHUTDOWN_GRACE_MARGIN_MS = 2000;
const BACKEND_STOP_GRACE_PERIOD_MS = 15000;
const MAX_SHUTDOWN_TIMEOUT_MS = BACKEND_STOP_GRACE_PERIOD_MS - SHUTDOWN_GRACE_MARGIN_MS - 1000;
const DEFAULT_AUDIT_MAX_LIMIT = 100;
const VALID_AUTH_POLICIES = new Set(['', 'required', 'legacy-no-auth']);
const MONGO_DATABASE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PORT_PATTERN = /^[0-9]{1,5}$/;
const INT_PATTERN = /^[0-9]+$/;
const HOST_LABEL_PATTERN = /^[a-z0-9-]+$/;
const IPV6_CHARS_PATTERN = /^[0-9a-f:.]+$/;

const createRuntimeConfigError = (message) => {
    const error = new Error(message);
    error.code = 'RUNTIME_CONFIG_INVALID';
    return error;
};

const parseBoundedInt = (raw, { label, fallback, min, max }) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const trimmed = String(raw).trim();
    if (!INT_PATTERN.test(trimmed)) {
        throw createRuntimeConfigError(`${label} inválido: informe um número inteiro entre ${min} e ${max}.`);
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw createRuntimeConfigError(`${label} inválido: informe um número inteiro entre ${min} e ${max}.`);
    }
    return value;
};

const parseNumericPort = (raw, label) => {
    const trimmed = String(raw).trim();
    if (!PORT_PATTERN.test(trimmed)) {
        throw createRuntimeConfigError(`${label} inválida: informe um número inteiro entre 1 e 65535.`);
    }
    const port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw createRuntimeConfigError(`${label} inválida: informe um número inteiro entre 1 e 65535.`);
    }
    return port;
};

const parsePort = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return DEFAULT_PORT;
    }
    return parseNumericPort(raw, 'PORT');
};

const isValidHost = (host) => {
    if (!host || host.length > 253) return false;
    if (host.startsWith('[') && host.endsWith(']')) {
        const inner = host.slice(1, -1);
        return inner.length > 0 && inner.includes(':') && IPV6_CHARS_PATTERN.test(inner);
    }
    if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
    const labels = host.split('.');
    return labels.every(
        (label) =>
            label.length > 0 &&
            label.length <= 63 &&
            HOST_LABEL_PATTERN.test(label) &&
            !label.startsWith('-') &&
            !label.endsWith('-')
    );
};

const parseAllowedMongoHosts = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return new Set(DEFAULT_ALLOWED_MONGO_HOSTS);
    }
    const hosts = new Set();
    for (const part of String(raw).split(',')) {
        const host = part.trim().toLowerCase();
        if (!host || host === '*' || !isValidHost(host)) {
            throw createRuntimeConfigError('MONGO_ALLOWED_HOSTS contém host inválido ou wildcard não permitido.');
        }
        hosts.add(host);
    }
    if (hosts.size === 0) {
        throw createRuntimeConfigError('MONGO_ALLOWED_HOSTS deve listar ao menos um host válido.');
    }
    return hosts;
};

const parseMongoHostEntry = (entry, isSrv) => {
    if (!entry) {
        throw createRuntimeConfigError('MONGO_URI contém host vazio.');
    }
    let host = entry;
    let portRaw = null;
    if (entry.startsWith('[')) {
        const closing = entry.indexOf(']');
        if (closing === -1) {
            throw createRuntimeConfigError('MONGO_URI contém endereço IPv6 inválido.');
        }
        host = entry.slice(0, closing + 1).toLowerCase();
        const trailing = entry.slice(closing + 1);
        if (trailing) {
            if (!trailing.startsWith(':')) {
                throw createRuntimeConfigError('MONGO_URI contém separador de porta inválido.');
            }
            portRaw = trailing.slice(1);
        }
    } else {
        const colon = entry.indexOf(':');
        if (colon !== -1) {
            if (entry.indexOf(':', colon + 1) !== -1) {
                throw createRuntimeConfigError('MONGO_URI contém formato de host/porta inválido.');
            }
            host = entry.slice(0, colon).toLowerCase();
            portRaw = entry.slice(colon + 1);
        } else {
            host = entry.toLowerCase();
        }
    }
    if (!isValidHost(host)) {
        throw createRuntimeConfigError('MONGO_URI contém host inválido.');
    }
    if (portRaw !== null) {
        if (isSrv) {
            throw createRuntimeConfigError('MONGO_URI com mongodb+srv:// não permite porta explícita.');
        }
        parseNumericPort(portRaw, 'Porta de MONGO_URI');
    }
    return host;
};

const validateMongoConfig = ({ mongoUri, allowedHosts, authPolicy } = {}) => {
    const uri = (mongoUri === undefined || mongoUri === null || String(mongoUri).trim() === '')
        ? DEFAULT_MONGO_URI
        : String(mongoUri).trim();

    if (/\s/.test(uri)) {
        throw createRuntimeConfigError('MONGO_URI inválida: espaços ou quebras de linha não são permitidos.');
    }

    let isSrv = false;
    let rest;
    if (uri.startsWith('mongodb://')) {
        rest = uri.slice('mongodb://'.length);
    } else if (uri.startsWith('mongodb+srv://')) {
        isSrv = true;
        rest = uri.slice('mongodb+srv://'.length);
    } else {
        throw createRuntimeConfigError('MONGO_URI inválida: use o esquema mongodb:// ou mongodb+srv://.');
    }

    const slashIndex = rest.indexOf('/');
    const queryBeforeSlash = rest.indexOf('?');
    if (slashIndex === -1 || (queryBeforeSlash !== -1 && queryBeforeSlash < slashIndex)) {
        throw createRuntimeConfigError('MONGO_URI inválida: informe o nome do banco de dados no caminho.');
    }

    const authority = rest.slice(0, slashIndex);
    const pathAndQuery = rest.slice(slashIndex + 1);
    const queryIndex = pathAndQuery.indexOf('?');
    const database = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
    if (!MONGO_DATABASE_PATTERN.test(database)) {
        throw createRuntimeConfigError('MONGO_URI inválida: nome do banco de dados ausente ou inválido.');
    }

    const firstAt = authority.indexOf('@');
    const lastAt = authority.lastIndexOf('@');
    if (firstAt !== lastAt) {
        throw createRuntimeConfigError('MONGO_URI inválida: codifique caracteres reservados nas credenciais.');
    }

    let hasCredentials = false;
    let hostsSegment = authority;
    if (lastAt !== -1) {
        const userinfo = authority.slice(0, lastAt);
        const colon = userinfo.indexOf(':');
        if (colon <= 0 || colon === userinfo.length - 1 || userinfo.indexOf(':', colon + 1) !== -1) {
            throw createRuntimeConfigError('MONGO_URI inválida: credenciais incompletas.');
        }
        hasCredentials = true;
        hostsSegment = authority.slice(lastAt + 1);
    }

    const allowedSet = parseAllowedMongoHosts(allowedHosts);
    const rawHosts = hostsSegment.split(',');
    if (isSrv && rawHosts.length > 1) {
        throw createRuntimeConfigError('MONGO_URI com mongodb+srv:// aceita apenas um host.');
    }

    const hosts = rawHosts.map((entry) => parseMongoHostEntry(entry, isSrv));
    for (const host of hosts) {
        if (!allowedSet.has(host)) {
            throw createRuntimeConfigError('MONGO_URI aponta para um destino fora de MONGO_ALLOWED_HOSTS.');
        }
    }

    const normalizedPolicy = authPolicy === undefined || authPolicy === null
        ? ''
        : String(authPolicy).trim().toLowerCase();
    if (!VALID_AUTH_POLICIES.has(normalizedPolicy)) {
        throw createRuntimeConfigError('MONGO_AUTH_POLICY inválida: use "required" ou "legacy-no-auth".');
    }

    let authMode;
    if (hasCredentials) {
        authMode = 'authenticated';
    } else if (normalizedPolicy === 'legacy-no-auth') {
        authMode = 'legacy-no-auth';
    } else {
        throw createRuntimeConfigError(
            'MONGO_AUTH_POLICY ausente assume "required" e exige credenciais em MONGO_URI; defina MONGO_AUTH_POLICY como "required" (com credenciais) ou "legacy-no-auth" (instalação existente sem autenticação).'
        );
    }

    return { mongoUri: uri, hosts, database, authMode };
};

const parseStrictOrigin = (raw, label = 'Origem') => {
    if (typeof raw !== 'string') {
        throw createRuntimeConfigError(`${label} inválida.`);
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '*' || trimmed.includes(',') || /\s/.test(trimmed)) {
        throw createRuntimeConfigError(`${label} inválida: informe apenas protocolo, host e porta opcional.`);
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw createRuntimeConfigError(`${label} inválida: formato de URL não reconhecido.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw createRuntimeConfigError(`${label} inválida: use http:// ou https://.`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
        throw createRuntimeConfigError(`${label} inválida: não inclua credenciais, caminho, query ou fragmento.`);
    }
    const afterScheme = parsed.protocol.length + 2;
    if (trimmed.indexOf('/', afterScheme) !== -1 || trimmed.includes('?') || trimmed.includes('#')) {
        throw createRuntimeConfigError(`${label} inválida: remova barra final, caminho, query ou fragmento.`);
    }
    return parsed.origin;
};

const validatePublicUrl = (raw) => {
    const value = (raw === undefined || raw === null || String(raw).trim() === '')
        ? DEFAULT_FRONTEND_URL
        : String(raw).trim();

    if (value === '*' || value.includes(',') || /\s/.test(value)) {
        throw createRuntimeConfigError(
            'FRONTEND_URL deve ser uma única URL pública; configure origens extras em CORS_ALLOWED_ORIGINS.'
        );
    }
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        throw createRuntimeConfigError('FRONTEND_URL inválida: informe uma URL http:// ou https://.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw createRuntimeConfigError('FRONTEND_URL inválida: use http:// ou https://.');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw createRuntimeConfigError('FRONTEND_URL inválida: não inclua credenciais, query ou fragmento.');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return {
        publicUrl: `${parsed.origin}${cleanPath}`,
        origin: parsed.origin,
    };
};

const parseCorsAllowedOrigins = (raw, publicOrigin) => {
    const allowed = new Set([parseStrictOrigin(publicOrigin, 'Origem pública')]);
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return allowed;
    }
    for (const part of String(raw).split(',')) {
        const trimmed = part.trim();
        if (!trimmed) {
            throw createRuntimeConfigError('CORS_ALLOWED_ORIGINS contém entrada vazia.');
        }
        allowed.add(parseStrictOrigin(trimmed, 'CORS_ALLOWED_ORIGINS'));
    }
    return allowed;
};

const isCorsOriginAllowed = (requestOrigin, allowedOrigins) => {
    if (!requestOrigin) return true;
    try {
        const normalized = parseStrictOrigin(requestOrigin, 'Origin');
        return allowedOrigins.has(normalized);
    } catch {
        return false;
    }
};

const getHttpOriginConfig = (env = process.env) => {
    const { publicUrl, origin } = validatePublicUrl(env.FRONTEND_URL);
    const allowedOrigins = parseCorsAllowedOrigins(env.CORS_ALLOWED_ORIGINS, origin);
    return { publicUrl, publicOrigin: origin, allowedOrigins };
};

const getQueryLimits = (env = process.env) => ({
    mongoQueryMaxTimeMs: parseBoundedInt(env.MONGO_QUERY_MAX_TIME_MS, {
        label: 'MONGO_QUERY_MAX_TIME_MS',
        fallback: DEFAULT_MONGO_QUERY_MAX_TIME_MS,
        min: 500,
        max: 60000,
    }),
    auditMaxLimit: parseBoundedInt(env.AUDIT_MAX_LIMIT, {
        label: 'AUDIT_MAX_LIMIT',
        fallback: DEFAULT_AUDIT_MAX_LIMIT,
        min: 1,
        max: 500,
    }),
});

const getRuntimeConfig = (env = process.env, { cpuCount = os.cpus().length } = {}) => {
    const port = parsePort(env.PORT);
    const mongo = validateMongoConfig({
        mongoUri: env.MONGO_URI,
        allowedHosts: env.MONGO_ALLOWED_HOSTS,
        authPolicy: env.MONGO_AUTH_POLICY,
    });
    const httpOrigins = getHttpOriginConfig(env);
    const queryLimits = getQueryLimits(env);
    const defaultWorkers = Math.min(Math.max(1, cpuCount || 1), DEFAULT_MAX_WORKERS);
    return {
        port,
        mongoUri: mongo.mongoUri,
        mongoHosts: mongo.hosts,
        mongoDatabase: mongo.database,
        mongoAuthMode: mongo.authMode,
        webConcurrency: parseBoundedInt(env.WEB_CONCURRENCY, {
            label: 'WEB_CONCURRENCY',
            fallback: defaultWorkers,
            min: 1,
            max: 16,
        }),
        mongoMaxPoolSize: parseBoundedInt(env.MONGO_MAX_POOL_SIZE, {
            label: 'MONGO_MAX_POOL_SIZE',
            fallback: DEFAULT_MONGO_MAX_POOL_SIZE,
            min: 1,
            max: 100,
        }),
        mongoServerSelectionTimeoutMs: parseBoundedInt(env.MONGO_SERVER_SELECTION_TIMEOUT_MS, {
            label: 'MONGO_SERVER_SELECTION_TIMEOUT_MS',
            fallback: DEFAULT_MONGO_SERVER_SELECTION_TIMEOUT_MS,
            min: 500,
            max: 60000,
        }),
        mongoSocketTimeoutMs: parseBoundedInt(env.MONGO_SOCKET_TIMEOUT_MS, {
            label: 'MONGO_SOCKET_TIMEOUT_MS',
            fallback: DEFAULT_MONGO_SOCKET_TIMEOUT_MS,
            min: 1000,
            max: 120000,
        }),
        shutdownTimeoutMs: parseBoundedInt(env.SHUTDOWN_TIMEOUT_MS, {
            label: 'SHUTDOWN_TIMEOUT_MS',
            fallback: DEFAULT_SHUTDOWN_TIMEOUT_MS,
            min: 1000,
            max: MAX_SHUTDOWN_TIMEOUT_MS,
        }),
        ...queryLimits,
        ...httpOrigins,
    };
};

module.exports = {
    DEFAULT_PORT,
    DEFAULT_MONGO_URI,
    DEFAULT_FRONTEND_URL,
    SHUTDOWN_GRACE_MARGIN_MS,
    BACKEND_STOP_GRACE_PERIOD_MS,
    MAX_SHUTDOWN_TIMEOUT_MS,
    parsePort,
    parseBoundedInt,
    parseAllowedMongoHosts,
    validateMongoConfig,
    parseStrictOrigin,
    validatePublicUrl,
    parseCorsAllowedOrigins,
    isCorsOriginAllowed,
    getHttpOriginConfig,
    getQueryLimits,
    getRuntimeConfig,
};

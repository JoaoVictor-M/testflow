// Authenticated part of the full DAST scan, against the disposable stack only. .zap/endpoints.json is
// the inventory of endpoints and profiles; the backend tests keep it equal to the registered routes.
//   seed <report dir> <secret dir>      creates synthetic accounts and data, writes one API
//                                       description per profile and the token of each session
//   coverage <profile> <backend log>    fails unless the scan exercised the whole scope of the profile
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROLES = ['viewer', 'analyst', 'admin'];
const loadInventory = () => JSON.parse(fs.readFileSync(path.join(__dirname, '../../.zap/endpoints.json'), 'utf8'));
const name = ({ method, path: route }) => `${method} ${route}`;

const scanScope = (inventory, profile) => (profile === 'anonymous'
    ? inventory
    : inventory.filter(({ access, endsSession }) => access !== 'public' && access.includes(profile) && !endsSession));

const fill = (value, ids) => {
    if (Array.isArray(value)) return value.map((item) => fill(item, ids));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, ids)]));
    }
    if (typeof value !== 'string') return value;
    return value.replace(/\{(\w+)\}/g, (_, key) => {
        if (!ids[key]) throw new Error(`no seeded value for ${key}`);
        return ids[key];
    });
};

const parameters = (values, where, ids) => Object.entries(fill(values ?? {}, ids))
    .map(([key, example]) => ({ name: key, in: where, required: where === 'path', schema: { type: 'string' }, example }));

const buildOpenApi = (inventory, profile, ids, url) => {
    const paths = {};
    for (const endpoint of scanScope(inventory, profile)) {
        const route = endpoint.path.replace(/:(\w+)/g, '{$1}');
        const operation = {
            parameters: [...parameters(endpoint.params, 'path', ids), ...parameters(endpoint.query, 'query', ids)],
            responses: { 200: { description: 'ok' } }
        };
        if (endpoint.body) {
            operation.requestBody = { content: { 'application/json': {
                schema: { type: 'object' }, example: fill(endpoint.body, ids)
            } } };
        }
        paths[route] = { ...paths[route], [endpoint.method.toLowerCase()]: operation };
    }
    return { openapi: '3.0.3', info: { title: `TestFlow (${profile})`, version: '1' }, servers: [{ url }], paths };
};

// The request log carries the route template; a route registered for two paths logs both.
const requests = (logLines) => logLines.flatMap((text) => {
    try {
        const { method, route, status } = JSON.parse(text);
        return route ? [{ method, routes: route.split(','), status }] : [];
    } catch {
        return [];
    }
});

// The container probes are left out of the request log; the seed checks them instead.
const measurable = (inventory, profile) => scanScope(inventory, profile).filter(({ logged }) => logged !== false);

const coverageGaps = (inventory, profile, logLines) => {
    const seen = requests(logLines);
    return measurable(inventory, profile).flatMap((endpoint) => {
        const statuses = seen.filter(({ method, routes }) => method === endpoint.method && routes.includes(endpoint.path))
            .map(({ status }) => status);
        if (profile !== 'anonymous') {
            return statuses.some((status) => status !== 401 && status !== 403)
                ? [] : [`${name(endpoint)}: never accepted for ${profile}`];
        }
        if (statuses.length === 0) return [`${name(endpoint)}: never requested`];
        const accepted = endpoint.access === 'public' ? undefined : statuses.find((status) => status !== 401);
        return accepted ? [`${name(endpoint)}: answered anonymous with ${accepted}`] : [];
    });
};

// Satisfies the password rules: upper case, lower case, digit and symbol.
const newPassword = () => `Aa1@${randomBytes(16).toString('hex')}`;

const client = (base) => async (method, route, { token, body, form, expect = 200 } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: form ?? (body && JSON.stringify(body)) });
    // Never print bodies: they may carry tokens.
    if (response.status !== expect) throw new Error(`${method} ${route}: expected ${expect}, got ${response.status}`);
    return (response.headers.get('content-type') ?? '').includes('json') ? response.json() : null;
};

const login = async (api, username, password) =>
    (await api('POST', '/api/auth/login', { body: { username, password } })).token;

const createAccount = async (api, token, label, role) => {
    const { user } = await api('POST', '/api/auth/register', {
        token, expect: 201, body: { name: `Dast ${label}`, email: `dast.${label}@example.test`, role }
    });
    const password = newPassword();
    await api('PUT', `/api/users/${user._id}`, { token, body: { password } });
    return { id: user._id, username: user.username, password };
};

// Each profile gets its own catalogue, so that one scan deleting data does not empty the next.
const createCatalogue = async (api, token, label) => {
    const project = await api('POST', '/api/projects', { token, expect: 201, body: { title: `Projeto ${label}` } });
    const demanda = await api('POST', '/api/demandas', {
        token, expect: 201, body: { demandaId: `DAST-${label}`, nome: `Demanda ${label}`, project: project._id }
    });
    const scenario = await api('POST', '/api/scenarios', {
        token, expect: 201, body: { title: `Cenário ${label}`, description: 'Sintético', steps: ['Passo'], expectedResult: 'Ok', demanda: demanda._id }
    });
    const form = new FormData();
    form.append('file', new Blob(['evidencia sintetica'], { type: 'text/plain' }), 'evidencia.txt');
    const { evidences } = await api('POST', `/api/demandas/${demanda._id}/evidence`, { token, form, expect: 201 });
    return { projectId: project._id, demandaId: demanda._id, scenarioId: scenario._id, evidenceId: evidences[0]._id };
};

// Readiness of the target as each profile sees it: every read in its scope answers 200.
const probeReads = async (api, inventory, role, token, ids) => {
    for (const endpoint of scanScope(inventory, role).filter(({ method }) => method === 'GET')) {
        const route = endpoint.path.replace(/:(\w+)/g, (_, key) => fill(endpoint.params[key], ids));
        const query = new URLSearchParams(fill(endpoint.query ?? {}, ids)).toString();
        await api('GET', query ? `${route}?${query}` : route, { token });
    }
};

const seed = async ({ base, setupCode, reportDir, secretDir }) => {
    const api = client(base);
    const inventory = loadInventory();
    // Real readiness of the target: the server answers and MongoDB responds.
    for (const { method, path: route } of inventory.filter(({ logged }) => logged === false)) await api(method, route);
    const password = newPassword();
    const { username } = await api('POST', '/api/setup', {
        expect: 201, body: { name: 'Dast admin', email: 'dast.admin@example.test', password, code: setupCode }
    });
    const adminToken = await login(api, username, password);
    const accounts = { admin: { username, password } };
    for (const role of ['analyst', 'viewer']) accounts[role] = await createAccount(api, adminToken, role, role);
    // The account the admin scan changes and removes is never one of the scanning sessions.
    const target = await createAccount(api, adminToken, 'alvo', 'viewer');

    for (const role of ROLES) {
        const ids = { ...await createCatalogue(api, adminToken, role), userId: target.id };
        const account = accounts[role];
        await api('POST', '/api/auth/logout', { token: await login(api, account.username, account.password) });
        const token = await login(api, account.username, account.password);
        await probeReads(api, inventory, role, token, ids);
        fs.writeFileSync(path.join(secretDir, `zap-${role}.env`), `ZAP_AUTH_HEADER_VALUE=Bearer ${token}\n`, { mode: 0o600 });
        fs.writeFileSync(path.join(reportDir, `openapi-${role}.json`), JSON.stringify(buildOpenApi(inventory, role, ids, base)));
        if (role === 'admin') {
            fs.writeFileSync(path.join(reportDir, 'openapi-anonymous.json'), JSON.stringify(buildOpenApi(inventory, 'anonymous', ids, base)));
        }
    }
    fs.writeFileSync(path.join(secretDir, 'zap-anonymous.env'), '', { mode: 0o600 });
};

const main = async ([command, ...args]) => {
    if (command === 'seed') {
        const [reportDir, secretDir] = args;
        await seed({ base: process.env.DAST_API, setupCode: process.env.DAST_SETUP_CODE, reportDir, secretDir });
        return;
    }
    if (command !== 'coverage') throw new Error('usage: dast-api.cjs seed <report dir> <secret dir> | coverage <profile> <log>');
    const [profile, log] = args;
    const inventory = loadInventory();
    const gaps = coverageGaps(inventory, profile, fs.readFileSync(log, 'utf8').split('\n'));
    for (const gap of gaps) console.error(`dast coverage: ${gap}`);
    const total = measurable(inventory, profile).length;
    console.log(`dast coverage: ${profile} ${total - gaps.length}/${total} endpoints`);
    if (gaps.length) process.exitCode = 1;
};

if (require.main === module) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(`dast-api: ${error.message}`);
        process.exit(1);
    });
}

module.exports = { buildOpenApi, coverageGaps, scanScope };

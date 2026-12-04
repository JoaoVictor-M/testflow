const assert = require('node:assert/strict');
const test = require('node:test');
const { buildOpenApi, coverageGaps, probePlan, scanScope } = require('../ci/dast-api.cjs');

const INVENTORY = [
    { method: 'GET', path: '/api/open', access: 'public' },
    { method: 'GET', path: '/probe', access: 'public', logged: false },
    { method: 'POST', path: '/api/items/:id', access: ['admin'], params: { id: '{itemId}' }, body: { project: '{itemId}', tags: ['a'] } },
    { method: 'GET', path: '/api/items', access: ['admin', 'viewer'], query: { owner: '{itemId}' } },
    { method: 'POST', path: '/api/logout', access: ['admin', 'viewer'], endsSession: true }
];
const IDS = { itemId: 'abc123' };
const paths = (profile) => scanScope(INVENTORY, profile).map(({ path }) => path);
const line = (method, route, status) => JSON.stringify({ msg: 'requisição concluída', method, route, status });

test('anonymous scans everything; a profile scans what it may call and keeps its session', () => {
    assert.deepEqual(paths('anonymous'), ['/api/open', '/probe', '/api/items/:id', '/api/items', '/api/logout']);
    assert.deepEqual(paths('admin'), ['/api/items/:id', '/api/items']);
    assert.deepEqual(paths('viewer'), ['/api/items']);
});

test('the API description carries the concrete ids of the seeded data', () => {
    const { servers, paths: described } = buildOpenApi(INVENTORY, 'admin', IDS, 'http://api:3000');

    assert.deepEqual(servers, [{ url: 'http://api:3000' }]);
    const post = described['/api/items/{id}'].post;
    assert.deepEqual(post.parameters.map(({ name, in: where, example }) => [name, where, example]), [['id', 'path', 'abc123']]);
    assert.deepEqual(post.requestBody.content['application/json'].example, { project: 'abc123', tags: ['a'] });
    assert.deepEqual(described['/api/items'].get.parameters.map(({ in: where, example }) => [where, example]), [['query', 'abc123']]);
    assert.throws(() => buildOpenApi(INVENTORY, 'admin', {}, 'http://api:3000'), /itemId/);
});

test('a profile is covered only when every endpoint of its scope accepted it', () => {
    const accepted = [line('POST', '/api/items/:id', 400), line('GET', '/api/items', 200)];

    assert.deepEqual(coverageGaps(INVENTORY, 'admin', accepted), []);
    assert.deepEqual(coverageGaps(INVENTORY, 'admin', [line('GET', '/api/items', 200), line('POST', '/api/items/:id', 401)]),
        ['POST /api/items/:id: never accepted for admin']);
    assert.deepEqual(coverageGaps(INVENTORY, 'viewer', ['not json']), ['GET /api/items: never accepted for viewer']);
});

test('anonymous must reach every logged endpoint and be refused by every protected one', () => {
    const refused = [line('GET', '/api/open', 200), line('POST', '/api/items/:id', 401),
        line('GET', '/api/items,/api/items/all', 401), line('POST', '/api/logout', 401)];

    assert.deepEqual(coverageGaps(INVENTORY, 'anonymous', refused), []);
    assert.deepEqual(coverageGaps(INVENTORY, 'anonymous', [...refused, line('GET', '/api/items', 200)]),
        ['GET /api/items: answered anonymous with 200']);
    assert.deepEqual(coverageGaps(INVENTORY, 'anonymous', refused.slice(1)), ['GET /api/open: never requested']);
});

test('a limited or broken answer is not coverage', () => {
    const items = line('GET', '/api/items', 200);

    for (const status of [429, 500, 503]) {
        assert.deepEqual(coverageGaps(INVENTORY, 'admin', [items, line('POST', '/api/items/:id', status)]),
            ['POST /api/items/:id: never accepted for admin'], String(status));
        assert.deepEqual(coverageGaps(INVENTORY, 'anonymous', [line('GET', '/api/open', status),
            line('POST', '/api/items/:id', 401), line('GET', '/api/items', 401), line('POST', '/api/logout', 401)]),
        ['GET /api/open: never answered anonymous'], String(status));
    }
    assert.deepEqual(coverageGaps(INVENTORY, 'viewer', [line('GET', '/api/items', 429), items]), []);
});

test('every endpoint of a profile gets one valid call, with removals last and children first', () => {
    const inventory = [
        { method: 'DELETE', path: '/api/parents/:id', access: ['admin'] },
        { method: 'DELETE', path: '/api/children/:id', access: ['admin'] },
        { method: 'POST', path: '/api/parents', access: ['admin'] },
        { method: 'GET', path: '/api/parents', access: ['admin'] },
        { method: 'POST', path: '/api/open', access: 'public', expect: 400 }
    ];
    const plan = (profile) => probePlan(inventory, profile)
        .map(({ endpoint, expect }) => `${endpoint.method} ${endpoint.path} ${expect ?? 'ok'}`);

    assert.deepEqual(plan('admin'), ['GET /api/parents ok', 'POST /api/parents ok',
        'DELETE /api/children/:id ok', 'DELETE /api/parents/:id ok']);
    assert.deepEqual(plan('anonymous'), ['GET /api/parents 401', 'POST /api/parents 401', 'POST /api/open 400',
        'DELETE /api/children/:id 401', 'DELETE /api/parents/:id 401']);
});

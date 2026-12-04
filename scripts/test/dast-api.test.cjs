const assert = require('node:assert/strict');
const test = require('node:test');
const { buildOpenApi, coverageGaps, scanScope } = require('../ci/dast-api.cjs');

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

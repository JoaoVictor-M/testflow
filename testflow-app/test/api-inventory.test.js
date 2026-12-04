// O catálogo que o DAST percorre precisa bater com as rotas registradas e com o acesso de cada perfil.
const os = require('node:os');
const path = require('node:path');
process.env.ALLOWLIST_PATH = path.join(os.tmpdir(), `testflow-inventory-${process.pid}.json`);

const { call, createProfiles } = require('./support/api');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { after, before, describe, test } = require('node:test');
const mongoose = require('mongoose');
const { connectTo, dropAndDisconnect } = require('./support/database');
const { app } = require('../server');
const inventory = require('../../.zap/endpoints.json');

const PROFILES = ['anonymous', 'viewer', 'analyst', 'admin'];
const key = (method, route) => `${method.toUpperCase()} ${route}`;

const registeredRoutes = () => app.router.stack.filter(({ route }) => route)
    .flatMap(({ route }) => [route.path].flat()
        .flatMap((routePath) => Object.keys(route.methods).map((method) => key(method, routePath))));

describe('catálogo de endpoints e perfis', () => {
    let profiles;
    before(async () => {
        await connectTo('testflow-test-api-inventory');
        await mongoose.connection.db.dropDatabase();
        profiles = await createProfiles();
    });
    after(async () => {
        await dropAndDisconnect();
        fs.rmSync(process.env.ALLOWLIST_PATH, { force: true });
    });

    test('lista exatamente as rotas registradas', () => {
        const listed = inventory.map(({ method, path: route }) => key(method, route));

        assert.deepEqual([...listed].sort(), registeredRoutes().sort());
        assert.equal(new Set(listed).size, listed.length);
    });

    test('cada perfil é aceito ou recusado como o catálogo diz', async () => {
        const mismatches = [];
        // Encerrar a sessão invalida o token: essas rotas vão por último.
        const ordered = [...inventory].sort((a, b) => Number(Boolean(a.endsSession)) - Number(Boolean(b.endsSession)));
        for (const { method, path: route, access } of ordered) {
            const url = route.replace(/:\w+/g, () => String(new mongoose.Types.ObjectId()));
            for (const profile of PROFILES) {
                const { status } = await call(method.toLowerCase(), url, profiles[profile]?.token).send({});
                let refusal = null;
                if (access !== 'public' && profile === 'anonymous') refusal = 401;
                else if (access !== 'public' && !access.includes(profile)) refusal = 403;
                const matches = refusal ? status === refusal : status !== 401 && status !== 403;
                if (!matches) mismatches.push(`${profile} ${key(method, route)}: ${status}`);
            }
        }

        assert.deepEqual(mismatches, []);
    });
});

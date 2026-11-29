const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const mongoose = require('mongoose');
const { call, createProfiles, tokenFor } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const User = require('../models/User');

const createUser = (username, role) => User.create({
    name: `Fixture ${username}`, username, email: `${username}@example.test`,
    password: 'senha-sintetica-1', role
});

const countAdmins = () => User.countDocuments({ role: 'admin' });
const roleOf = async (user) => (await User.findById(user._id).lean())?.role;

describe('gestão de contas por perfil e último administrador', () => {
    before(() => connectTo('testflow-test-users-rbac'));
    after(dropAndDisconnect);

    describe('matriz por perfil', () => {
        let profiles;

        before(async () => {
            await mongoose.connection.db.dropDatabase();
            profiles = await createProfiles();
        });

        const mutations = () => [
            ['post', '/api/auth/register', { username: 'nova.conta', name: 'Nova Conta', email: 'nova.conta@example.test' }],
            ['put', `/api/users/${profiles.viewer.user._id}`, { name: 'Alterado', role: 'analyst' }],
            ['put', `/api/users/${profiles.admin.user._id}`, { password: 'outra-senha-sintetica' }],
            ['delete', `/api/users/${profiles.viewer.user._id}`],
            ['delete', `/api/users/${profiles.admin.user._id}`],
            ['post', '/api/users/import', { users: [{ name: 'Importado Um', email: 'importado.um@example.test' }] }],
            ['post', '/api/users/generate-username', { name: 'Fixture Admin' }]
        ];

        const accounts = () => User.find({}, '-_id username name role password').sort({ username: 1 }).lean();

        for (const role of ['analyst', 'viewer']) {
            test(`${role} recebe 403 em toda mutação e nenhuma conta muda`, async () => {
                const before = await accounts();
                for (const [method, url, body] of mutations()) {
                    const response = await call(method, url, profiles[role].token).send(body);
                    assert.equal(response.status, 403, `${method} ${url}`);
                }
                assert.deepEqual(await accounts(), before);
            });
        }

        test('admin e analyst consultam as contas; viewer não', async () => {
            for (const url of ['/api/users', '/api/users/all']) {
                assert.equal((await call('get', url, profiles.admin.token)).status, 200, url);
                assert.equal((await call('get', url, profiles.analyst.token)).status, 200, url);
                assert.equal((await call('get', url, profiles.viewer.token)).status, 403, url);
            }
        });
    });

    describe('último administrador', () => {
        let first;
        let second;

        beforeEach(async () => {
            await mongoose.connection.db.dropDatabase();
            await User.init();
            first = await createUser('admin', 'admin');
            second = await createUser('fixture.segundo', 'admin');
        });

        const demote = (actor, target) => call('put', `/api/users/${target._id}`, tokenFor(actor)).send({ role: 'viewer' });
        const remove = (actor, target) => call('delete', `/api/users/${target._id}`, tokenFor(actor));

        test('o único admin não rebaixa a si mesmo e mantém a sessão', async () => {
            await second.deleteOne();

            const response = await demote(first, first);

            assert.equal(response.status, 409);
            assert.equal(await roleOf(first), 'admin');
            assert.equal((await call('get', '/api/users', tokenFor(first))).status, 200);
        });

        test('com outro admin, o primeiro pode se rebaixar ou ser excluído', async () => {
            const third = await createUser('fixture.terceiro', 'admin');

            assert.equal((await demote(third, third)).status, 200);
            assert.equal((await remove(second, first)).status, 200);
            assert.equal(await User.exists({ _id: first._id }), null);
            assert.equal(await countAdmins(), 1);
        });

        test('a conta inicial aparece na listagem para poder ser substituída', async () => {
            const response = await call('get', '/api/users', tokenFor(second));

            assert.ok(response.body.some((item) => item.username === 'admin'));
        });

        test('o admin não exclui a si mesmo, nem com o id em maiúsculas', async () => {
            const response = await call('delete', `/api/users/${first._id.toString().toUpperCase()}`, tokenFor(first));

            assert.equal(response.status, 400);
            assert.ok(await User.exists({ _id: first._id }));
        });

        const races = {
            'um exclui o outro': () => [remove(first, second), remove(second, first)],
            'um rebaixa o outro': () => [demote(first, second), demote(second, first)],
            'um rebaixa e o outro exclui': () => [demote(first, second), remove(second, first)],
            'os dois se rebaixam': () => [demote(first, first), demote(second, second)],
            'um se rebaixa enquanto é preciso excluir o outro': () => [demote(first, first), remove(first, second)]
        };

        for (const [name, race] of Object.entries(races)) {
            test(`duas requisições simultâneas (${name}) deixam um admin`, async () => {
                const statuses = (await Promise.all(race())).map((response) => response.status);

                assert.equal(statuses.filter((status) => status === 200).length, 1, `status ${statuses}`);
                assert.ok(statuses.every((status) => [200, 401, 403, 409].includes(status)), `status ${statuses}`);
                assert.equal(await countAdmins(), 1);
            });
        }

        const lock = () => mongoose.connection.collection('accountlocks');
        const holdLock = (expiresAt) => lock().insertOne({ _id: 'user-accounts', owner: 'outro-processo', expiresAt });

        test('uma trava vencida, deixada por processo interrompido, não impede a operação', async () => {
            await holdLock(new Date(Date.now() - 1000));

            assert.equal((await remove(first, second)).status, 200);
            assert.equal(await lock().countDocuments(), 0);
        });

        test('com a trava ocupada além da espera, responde 503 sem alterar contas', async () => {
            await holdLock(new Date(Date.now() + 60_000));

            const response = await remove(first, second);

            assert.equal(response.status, 503);
            assert.ok(await User.exists({ _id: second._id }));
        });
    });
});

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
const adminCounter = async () => (await mongoose.connection.collection('admincounters').findOne({ _id: 'admins' }))?.count;

const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
};

// Segura a primeira escrita desse tipo em contas, já enviada pela API, até release().
const pauseFirstWrite = (t, method) => {
    const original = User.collection[method];
    const arrived = deferred();
    const gate = deferred();
    let paused = false;
    t.mock.method(User.collection, method, async function (...args) {
        if (!paused) {
            paused = true;
            arrived.resolve();
            await gate.promise;
        }
        return original.apply(this, args);
    });
    return { arrived: arrived.promise, release: gate.resolve };
};

// Faz as duas primeiras reservas de saída de admin partirem juntas, como em dois processos.
const overlapRemovals = (t) => {
    const { collection } = mongoose.model('AdminCounter');
    const original = collection.updateOne;
    const both = deferred();
    let waiting = 0;
    t.mock.method(collection, 'updateOne', async function (filter, ...rest) {
        if (filter.count && waiting < 2) {
            waiting += 1;
            if (waiting === 2) both.resolve();
            await both.promise;
        }
        return original.apply(this, [filter, ...rest]);
    });
};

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

        test('com outro admin, o primeiro pode se rebaixar', async () => {
            assert.equal((await demote(first, first)).status, 200);
            assert.equal(await roleOf(first), 'viewer');
            assert.equal(await countAdmins(), 1);
        });

        test('com outro admin, o primeiro pode ser excluído', async () => {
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

        const send = (request) => request.then((response) => response);

        const pausedChanges = {
            'exclusão': { method: 'findOneAndDelete', change: remove },
            'rebaixamento': { method: 'updateOne', change: demote }
        };

        for (const [name, { method, change }] of Object.entries(pausedChanges)) {
            test(`${name} parada no meio não deixa outra requisição zerar os admins`, async (t) => {
                const pause = pauseFirstWrite(t, method);
                const slow = send(change(first, second));
                await pause.arrived;

                const other = await change(second, first);
                pause.release();

                assert.equal(other.status, 409);
                assert.equal((await slow).status, 200);
                assert.equal(await countAdmins(), 1);
                assert.equal(await adminCounter(), 1);
            });
        }

        // Uma primeira saída cria o contador antes de sobrepor as outras duas.
        const startCounter = async () => assert.equal(
            (await demote(first, await createUser('fixture.extra', 'admin'))).status, 200
        );

        test('duas saídas sobrepostas, uma de cada admin, aplicam só uma', async (t) => {
            await startCounter();
            overlapRemovals(t);

            const statuses = (await Promise.all([remove(first, second), remove(second, first)]))
                .map((response) => response.status);

            assert.deepEqual(statuses.sort(), [200, 409]);
            assert.equal(await countAdmins(), 1);
            assert.equal(await adminCounter(), 1);
        });

        test('duas exclusões sobrepostas da mesma conta não gastam duas vagas', async (t) => {
            const third = await createUser('fixture.terceiro', 'admin');
            await startCounter();
            overlapRemovals(t);

            const statuses = (await Promise.all([remove(first, third), remove(second, third)]))
                .map((response) => response.status);

            assert.equal(statuses.filter((status) => status === 200).length, 1, `status ${statuses}`);
            assert.equal(await countAdmins(), 2);
            assert.equal(await adminCounter(), 2);
        });

        test('conta promovida entre a leitura e a exclusão não é excluída', async (t) => {
            const member = await createUser('fixture.membro', 'viewer');
            const pause = pauseFirstWrite(t, 'findOneAndDelete');
            const slow = send(remove(first, member));
            await pause.arrived;

            const promotion = await call('put', `/api/users/${member._id}`, tokenFor(second)).send({ role: 'admin' });
            pause.release();

            assert.equal(promotion.status, 200);
            assert.equal((await slow).status, 409);
            assert.equal(await roleOf(member), 'admin');
            assert.equal(await adminCounter(), 3);
        });

        const refusals = {
            'nome inválido': () => ({ name: 'x'.repeat(101) }),
            'username repetido': () => ({ username: first.username })
        };

        for (const [name, change] of Object.entries(refusals)) {
            test(`rebaixamento recusado pelo banco (${name}) não gasta a vaga`, async () => {
                await User.createIndexes();

                const refused = await call('put', `/api/users/${second._id}`, tokenFor(first))
                    .send({ role: 'viewer', ...change() });

                assert.equal(refused.status, 400);
                assert.equal((await demote(first, second)).status, 200);
            });
        }

        test('admins criados e promovidos pela API entram na contagem', async () => {
            const member = await createUser('fixture.membro', 'viewer');
            const created = await call('post', '/api/auth/register', tokenFor(first))
                .send({ name: 'Novo Admin', username: 'novo.admin', email: 'novo.admin@example.test', role: 'admin' });
            const promoted = await call('put', `/api/users/${member._id}`, tokenFor(first)).send({ role: 'admin' });

            assert.deepEqual([created.status, promoted.status], [201, 200]);
            assert.equal(await countAdmins(), 4);
            assert.equal(await adminCounter(), 4);
        });
    });
});

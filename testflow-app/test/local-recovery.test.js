const { call, tokenFor } = require('./support/api');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');
const { promisify } = require('node:util');
const mongoose = require('mongoose');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const { issueRecoveryCode } = require('../services/localRecovery');

const DATABASE = 'testflow-test-local-recovery';
const run = promisify(execFile);
const oldPassword = `Aa1@${'a'.repeat(12)}`;
const newPassword = `Bb2@${'b'.repeat(12)}`;
const WRONG_CODE = 'AAAAA-AAAAA-AAAAA-AAAAA';

const createUser = (username, role = 'admin') => User.create({
    name: `Conta ${username}`, username, email: `${username}@example.test`, password: oldPassword, role
});
const codeFor = async (username) => (await issueRecoveryCode(username)).code;
const recover = (username, code, password = newPassword) =>
    call('post', '/api/auth/local-recovery').send({ username, code, newPassword: password });
const login = (username, password) => call('post', '/api/auth/login').send({ username, password });
const stored = (username) => User.findOne({ username }).lean();

// O comando que o operador roda dentro do contêiner.
const runCommand = (...args) => run(process.execPath, [path.join(__dirname, '..', 'recovery-code.js'), ...args], {
    env: {
        ...process.env,
        MONGO_URI: `mongodb://mongodb-service:27017/${DATABASE}`,
        MONGO_AUTH_POLICY: 'legacy-no-auth'
    }
});

// Segura as duas primeiras leituras da conta até ambas verem o mesmo código.
const overlapReads = (t) => {
    const original = User.collection.findOne;
    let release;
    const both = new Promise((resolve) => { release = resolve; });
    let waiting = 0;
    t.mock.method(User.collection, 'findOne', async function (...args) {
        const found = await original.apply(this, args);
        waiting += 1;
        if (waiting === 2) release();
        await both;
        return found;
    });
};

describe('recuperação administrativa por código local', () => {
    before(() => connectTo(DATABASE));
    after(dropAndDisconnect);
    beforeEach(async () => {
        await mongoose.connection.db.dropDatabase();
        await User.init();
        await createUser('ana.admin');
        await createUser('bia.admin');
    });

    test('o código troca a senha uma única vez, sem abrir sessão e sem depender de e-mail', async () => {
        const code = await codeFor('ana.admin');

        const response = await recover('ana.admin', code.toLowerCase());

        assert.equal(response.status, 200);
        assert.deepEqual(Object.keys(response.body), ['message']);
        assert.equal((await login('ana.admin', newPassword)).status, 200);
        assert.equal((await login('ana.admin', oldPassword)).status, 401);
        assert.equal((await recover('ana.admin', code, `Cc3@${'c'.repeat(12)}`)).status, 403);
        assert.equal((await stored('ana.admin')).recoveryCodeHash, undefined);
    });

    test('o código de uma conta não recupera outra', async () => {
        const code = await codeFor('ana.admin');
        await codeFor('bia.admin');

        assert.equal((await recover('bia.admin', code)).status, 403);
        assert.equal((await login('bia.admin', oldPassword)).status, 200);
        assert.equal((await recover('ana.admin', code)).status, 200);
    });

    test('recusa por conta, código ou prazo tem sempre a mesma resposta', async () => {
        const expired = await codeFor('bia.admin');
        await User.updateOne({ username: 'bia.admin' }, { $set: { recoveryCodeExpires: new Date(Date.now() - 1000) } });
        await codeFor('ana.admin');

        const refusals = [
            await recover('ninguem', WRONG_CODE),
            await recover('ana.admin', WRONG_CODE),
            await recover('bia.admin', expired)
        ];

        assert.deepEqual(refusals.map(({ status }) => status), [403, 403, 403]);
        assert.equal(new Set(refusals.map(({ body }) => body.message)).size, 1);
    });

    test('só conta administrativa existente recebe código', async () => {
        await createUser('caio.analista', 'analyst');

        assert.deepEqual(await issueRecoveryCode('caio.analista'), { outcome: 'notAdmin' });
        assert.deepEqual(await issueRecoveryCode('ninguem'), { outcome: 'notFound' });
        assert.equal((await stored('caio.analista')).recoveryCodeHash, undefined);
    });

    test('conta rebaixada depois da emissão não é recuperada', async () => {
        const code = await codeFor('ana.admin');
        await User.updateOne({ username: 'ana.admin' }, { $set: { role: 'viewer' } });

        assert.equal((await recover('ana.admin', code)).status, 403);
    });

    test('um novo código substitui o anterior e nenhum fica guardado em claro', async () => {
        const replaced = await codeFor('ana.admin');
        const current = await codeFor('ana.admin');

        const saved = JSON.stringify(await stored('ana.admin'));
        assert.ok(!saved.includes(current));
        assert.ok(!saved.includes(current.replaceAll('-', '')));
        assert.equal((await recover('ana.admin', replaced)).status, 403);
        assert.equal((await recover('ana.admin', current)).status, 200);
    });

    test('dados recusados não gastam o código', async () => {
        const code = await codeFor('ana.admin');

        assert.equal((await recover('ana.admin', code, 'curta')).status, 400);
        assert.equal((await recover('ana.admin', code, `Aa1@${'x'.repeat(80)}`)).status, 400);
        assert.equal((await recover('ana.admin', undefined)).status, 400);
        assert.equal((await call('post', '/api/auth/local-recovery')
            .send({ username: 'ana.admin', code, newPassword, role: 'admin' })).status, 400);
        assert.equal((await recover('ana.admin', code)).status, 200);
    });

    test('duas submissões simultâneas usam o código uma vez só', async (t) => {
        const code = await codeFor('ana.admin');
        overlapReads(t);

        const responses = await Promise.all([
            recover('ana.admin', code), recover('ana.admin', code, `Cc3@${'c'.repeat(12)}`)
        ]);

        assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 403]);
        assert.equal((await stored('ana.admin')).sessionVersion, 1);
    });

    test('a recuperação encerra sessões e links de redefinição anteriores', async () => {
        const token = tokenFor(await User.findOne({ username: 'ana.admin' }));
        await User.updateOne({ username: 'ana.admin' }, {
            $set: { resetPasswordToken: 'hash-pendente', resetPasswordExpires: new Date(Date.now() + 60000) }
        });

        await recover('ana.admin', await codeFor('ana.admin'));

        assert.equal((await call('get', '/api/users', token)).status, 401);
        const account = await stored('ana.admin');
        assert.equal(account.resetPasswordToken, null);
        assert.equal(account.resetPasswordExpires, null);
    });

    test('troca de senha ou de perfil por um administrador anula o código pendente', async () => {
        const admin = await User.findOne({ username: 'bia.admin' });
        const target = await User.findOne({ username: 'ana.admin' });
        for (const change of [{ password: `Cc3@${'c'.repeat(12)}` }, { role: 'viewer' }]) {
            await codeFor('ana.admin');
            const response = await call('put', `/api/users/${target._id}`, tokenFor(admin)).send(change);
            assert.equal(response.status, 200);
            assert.equal((await stored('ana.admin')).recoveryCodeHash, undefined, Object.keys(change)[0]);
        }
    });

    test('código emitido durante a troca de senha ou de perfil também é anulado', async (t) => {
        const admin = await User.findOne({ username: 'bia.admin' });
        const target = await User.findOne({ username: 'ana.admin' });
        const original = User.prototype.save;
        let code;
        t.mock.method(User.prototype, 'save', async function (...args) {
            code = await codeFor('ana.admin');
            return original.apply(this, args);
        });

        for (const change of [{ password: `Cc3@${'c'.repeat(12)}` }, { role: 'viewer' }]) {
            const response = await call('put', `/api/users/${target._id}`, tokenFor(admin)).send(change);

            assert.equal(response.status, 200);
            assert.ok(code);
            assert.equal((await stored('ana.admin')).recoveryCodeHash, undefined, Object.keys(change)[0]);
            assert.equal((await stored('ana.admin')).recoveryCodeExpires, undefined, Object.keys(change)[0]);
        }
    });

    test('evento sem conta exige um autor identificado', async () => {
        const entry = (actor) => new AuditLog({ action: 'UPDATE', entity: 'User', entityId: new mongoose.Types.ObjectId(), actor });

        for (const actor of [undefined, {}, { name: '   ' }, { name: '', username: ' ' }]) {
            await assert.rejects(entry(actor).validate(), /user/, JSON.stringify(actor));
        }
        for (const actor of [{ name: 'Operador do servidor' }, { username: 'operador' }]) {
            await entry(actor).validate();
        }
    });

    test('redefinir a senha por e-mail anula o código pendente', async () => {
        const code = await codeFor('ana.admin');
        await User.updateOne({ username: 'ana.admin' }, { $set: {
            resetPasswordToken: createHash('sha256').update('link-sintetico').digest('hex'),
            resetPasswordExpires: new Date(Date.now() + 60000)
        } });

        const reset = await call('post', '/api/auth/reset-password').send({ token: 'link-sintetico', newPassword });

        assert.equal(reset.status, 200);
        assert.equal((await recover('ana.admin', code)).status, 403);
    });

    test('depois de entrar, o titular corrige o próprio e-mail', async () => {
        await recover('ana.admin', await codeFor('ana.admin'));
        const { body } = await login('ana.admin', newPassword);
        const { _id } = await stored('ana.admin');

        const response = await call('put', `/api/users/${_id}`, body.token).send({ email: 'correto@example.test' });

        assert.equal(response.status, 200);
        assert.equal((await stored('ana.admin')).email, 'correto@example.test');
    });

    test('a auditoria registra emissão e uso sem código, hash ou senha', async () => {
        const code = await codeFor('ana.admin');
        const { recoveryCodeHash, _id } = await stored('ana.admin');
        await recover('ana.admin', code);

        const entries = await AuditLog.find({ entity: 'User', entityId: _id }).sort({ createdAt: 1 }).lean();

        assert.deepEqual(entries.map(({ actor }) => actor.name), ['Operador do servidor', 'Conta ana.admin']);
        assert.equal(entries[0].user, undefined);
        assert.equal(String(entries[1].user), String(_id));
        const written = JSON.stringify(entries);
        for (const secret of [code, recoveryCodeHash, newPassword, (await stored('ana.admin')).password]) {
            assert.ok(!written.includes(secret));
        }
    });

    test('a edição de conta não leva o código para a auditoria nem para a resposta', async () => {
        await codeFor('ana.admin');
        const admin = await User.findOne({ username: 'bia.admin' });
        const target = await stored('ana.admin');

        const response = await call('put', `/api/users/${target._id}`, tokenFor(admin)).send({ name: 'Ana Nova' });

        const written = JSON.stringify([response.body, await AuditLog.find().lean()]);
        assert.ok(!written.includes(target.recoveryCodeHash));
        assert.ok(!written.includes('recoveryCode'));
    });

    test('limita as tentativas por origem', async () => {
        const code = await codeFor('ana.admin');
        const statuses = [];
        for (let attempt = 0; attempt < 11; attempt += 1) {
            statuses.push((await recover('ana.admin', WRONG_CODE)).status);
        }

        assert.deepEqual(statuses, [...Array(10).fill(403), 429]);
        assert.equal((await recover('ana.admin', code)).status, 429);
    });

    test('o comando local imprime só o código e recusa conta que não serve', async () => {
        const { stdout, stderr } = await runCommand('ana.admin');
        assert.match(stdout, /^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}\n$/);
        assert.match(stderr, /15 minutos/);
        assert.equal((await recover('ana.admin', stdout.trim())).status, 200);

        await createUser('caio.analista', 'analyst');
        for (const [args, reason] of [[[], /Informe o usuário/], [['ninguem'], /não encontrada/],
            [['caio.analista'], /Administrador/]]) {
            await assert.rejects(runCommand(...args), (error) => error.code === 1 && error.stdout === ''
                && reason.test(error.stderr));
        }
    });
});

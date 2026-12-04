const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');
const { promisify } = require('node:util');
const mongoose = require('mongoose');
const { call, tokenFor } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const User = require('../models/User');
const SetupState = require('../models/SetupState');
const AuditLog = require('../models/AuditLog');
const { issueSetupCode } = require('../services/setup');

const DATABASE = 'testflow-test-setup';
const run = promisify(execFile);
const password = `Aa1@${'x'.repeat(12)}`;

const form = (code, extra = {}) => ({
    name: 'João Victor Santana de Mello', email: 'primeiro@example.test', password, code, ...extra
});
const submit = (body) => call('post', '/api/setup').send(body);
const isRequired = async () => (await call('get', '/api/setup/status')).body.required;
const countUsers = () => User.countDocuments();

// O comando que o operador roda dentro do contêiner.
const runCommand = () => run(process.execPath, [path.join(__dirname, '..', 'setup-code.js')], {
    env: {
        ...process.env,
        MONGO_URI: `mongodb://mongodb-service:27017/${DATABASE}`,
        MONGO_AUTH_POLICY: 'legacy-no-auth'
    }
});

// Segura as duas primeiras gravações de conta até ambas chegarem ao banco.
const overlapInserts = (t) => {
    const original = User.collection.insertOne;
    let release;
    const both = new Promise((resolve) => { release = resolve; });
    let waiting = 0;
    t.mock.method(User.collection, 'insertOne', async function (...args) {
        waiting += 1;
        if (waiting === 2) release();
        await both;
        return original.apply(this, args);
    });
};

const insertLegacyAdmin = () => User.collection.insertOne({
    name: 'Administrador', username: 'admin', password: '$2b$10$legado', role: 'admin', createdAt: new Date()
});

describe('primeira configuração administrativa', () => {
    before(() => connectTo(DATABASE));
    after(dropAndDisconnect);
    beforeEach(async () => {
        await mongoose.connection.db.dropDatabase();
        await User.init();
    });

    test('instalação limpa pede configuração e não aceita cadastro sem código válido', async () => {
        assert.equal(await isRequired(), true);
        assert.equal((await submit(form(undefined))).status, 400);
        assert.equal((await submit(form('AAAAA-AAAAA-AAAAA-AAAAA'))).status, 403);
        await issueSetupCode();
        assert.equal((await submit(form('AAAAA-AAAAA-AAAAA-AAAAA'))).status, 403);
        assert.equal(await countUsers(), 0);
    });

    test('o código cria um administrador comum, sem abrir sessão, e fecha a configuração', async () => {
        const code = await issueSetupCode();

        const response = await submit(form(code.toLowerCase()));

        assert.equal(response.status, 201);
        assert.deepEqual(Object.keys(response.body).sort(), ['message', 'username']);
        assert.equal(response.body.username, 'joao.mello');
        const [admin] = await User.find().lean();
        assert.equal(admin.role, 'admin');
        assert.equal(admin.email, 'primeiro@example.test');
        assert.equal(await isRequired(), false);
        const login = await call('post', '/api/auth/login').send({ username: 'joao.mello', password });
        assert.equal(login.status, 200);
        const counter = await mongoose.connection.collection('admincounters').findOne({ _id: 'admins' });
        assert.equal(counter.count, 1);
    });

    test('a criação do primeiro administrador fica na auditoria com ele mesmo como autor', async () => {
        assert.equal((await submit(form(await issueSetupCode()))).status, 201);
        const [admin] = await User.find().lean();
        const [event] = await AuditLog.find({ action: 'CREATE', entity: 'User' }).lean();
        assert.equal(String(event.user), String(admin._id));
        assert.deepEqual(event.actor, { name: admin.name, username: admin.username });
    });

    test('código de tamanho diferente é recusado sem erro, enviado ou guardado', async () => {
        const code = await issueSetupCode();
        for (const wrong of [code.slice(0, -1), `${code}A`]) {
            assert.equal((await submit(form(wrong))).status, 403);
        }
        await SetupState.updateOne({ _id: 'setup' }, { $set: { codeHash: 'abcd' } });
        assert.equal((await submit(form(code))).status, 403);
        assert.equal(await countUsers(), 0);
    });

    test('o código não fica guardado em claro', async () => {
        const code = await issueSetupCode();
        const stored = JSON.stringify(await SetupState.collection.findOne({}));
        assert.ok(!stored.includes(code));
        assert.ok(!stored.includes(code.replaceAll('-', '')));
    });

    test('o cliente não escolhe perfil nem usuário', async () => {
        const code = await issueSetupCode();
        assert.equal((await submit(form(code, { role: 'viewer' }))).status, 400);
        assert.equal((await submit(form(code, { username: 'root' }))).status, 400);
        assert.equal(await countUsers(), 0);
    });

    test('dados recusados não gastam o código', async () => {
        const code = await issueSetupCode();
        for (const extra of [
            { password: 'curta' }, { password: 'somenteletrasminusculas' }, { password: `Aa1@${'x'.repeat(80)}` },
            { email: 'sem-arroba' }, { name: '***' }
        ]) {
            assert.equal((await submit(form(code, extra))).status, 400, JSON.stringify(Object.keys(extra)));
        }
        assert.equal(await countUsers(), 0);
        assert.equal((await submit(form(code))).status, 201);
    });

    test('código vencido é recusado e um novo substitui o anterior', async () => {
        const expired = await issueSetupCode();
        await SetupState.updateOne({}, { $set: { codeExpiresAt: new Date(Date.now() - 1000) } });
        assert.equal((await submit(form(expired))).status, 403);

        const replaced = await issueSetupCode();
        const current = await issueSetupCode();
        assert.equal((await submit(form(replaced))).status, 403);
        assert.equal((await submit(form(current))).status, 201);
    });

    test('depois de concluída, o código não se repete e nenhum outro é emitido', async () => {
        const code = await issueSetupCode();
        await submit(form(code));

        assert.equal((await submit(form(code, { email: 'outro@example.test' }))).status, 409);
        assert.equal(await issueSetupCode(), null);
        assert.equal((await SetupState.findOne().lean()).codeHash, undefined);
        assert.equal(await countUsers(), 1);
    });

    test('duas submissões simultâneas criam uma só conta', async (t) => {
        const code = await issueSetupCode();
        overlapInserts(t);

        const responses = await Promise.all([
            submit(form(code)),
            submit(form(code, { name: 'Outra Pessoa', email: 'outra@example.test' }))
        ]);

        assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 409]);
        assert.equal(await countUsers(), 1);
    });

    test('falha antes de gravar a conta mantém o código utilizável', async (t) => {
        const code = await issueSetupCode();
        const insert = t.mock.method(User.collection, 'insertOne', async () => { throw new Error('queda'); });
        assert.equal((await submit(form(code))).status, 500);
        insert.mock.restore();

        assert.equal(await isRequired(), true);
        assert.equal((await submit(form(code))).status, 201);
    });

    test('falha depois de gravar a conta não reabre a configuração', async (t) => {
        const code = await issueSetupCode();
        const original = SetupState.collection.updateOne;
        const broken = t.mock.method(SetupState.collection, 'updateOne', async function (filter, update, ...rest) {
            if (update.$min) throw new Error('queda');
            return original.apply(this, [filter, update, ...rest]);
        });
        assert.equal((await submit(form(code))).status, 500);
        broken.mock.restore();

        assert.equal((await submit(form(code, { email: 'outro@example.test' }))).status, 409);
        assert.equal(await isRequired(), false);
        assert.equal(await countUsers(), 1);
    });

    test('a conclusão persiste mesmo que não reste nenhuma conta', async () => {
        assert.equal((await submit(form(await issueSetupCode()))).status, 201);
        await User.deleteMany({});

        assert.equal(await isRequired(), false);
        assert.equal(await issueSetupCode(), null);
    });

    test('base com contas anteriores não é tratada como nova', async () => {
        await insertLegacyAdmin();

        assert.equal(await isRequired(), false);
        assert.equal((await submit(form('AAAAA-AAAAA-AAAAA-AAAAA'))).status, 409);
        assert.equal(await issueSetupCode(), null);
        await User.deleteMany({});
        assert.equal(await isRequired(), false);
    });

    test('administrador anterior sem email continua editável e pode ser regularizado', async () => {
        const { insertedId } = await insertLegacyAdmin();
        const token = tokenFor(await User.findById(insertedId));
        const edit = (body) => call('put', `/api/users/${insertedId}`, token).send(body);

        assert.equal((await edit({ name: 'Administradora' })).status, 200);
        assert.equal((await edit({ email: 'regularizado@example.test' })).status, 200);
        assert.equal((await User.findById(insertedId).lean()).email, 'regularizado@example.test');
    });

    test('limita as tentativas de código', async () => {
        const code = await issueSetupCode();
        const statuses = [];
        for (let attempt = 0; attempt < 11; attempt += 1) {
            statuses.push((await submit(form('AAAAA-AAAAA-AAAAA-AAAAA'))).status);
        }
        assert.deepEqual(statuses, [...Array(10).fill(403), 429]);
        assert.equal((await submit(form(code))).status, 429);
    });

    test('o comando local imprime só o código na saída e recusa instalação configurada', async () => {
        const { stdout, stderr } = await runCommand();
        assert.match(stdout, /^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}\n$/);
        assert.match(stderr, /15 minutos/);
        assert.equal((await submit(form(stdout.trim()))).status, 201);

        await assert.rejects(runCommand(), (error) => error.code === 1 && error.stdout === ''
            && /já foi configurada/.test(error.stderr));
    });
});

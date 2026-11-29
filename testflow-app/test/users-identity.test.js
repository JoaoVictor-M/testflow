const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, test } = require('node:test');
const mongoose = require('mongoose');
const { call, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const emailService = require('../services/emailService');

const PASSWORD = 'Senha-sintetica-1';

describe('usuário de login derivado do nome e e-mail da conta', () => {
    let admin;
    let viewer;

    before(() => connectTo('testflow-test-users-identity'));
    after(dropAndDisconnect);
    beforeEach(async () => {
        await mongoose.connection.dropDatabase();
        await User.createIndexes();
        ({ admin, viewer } = await createProfiles());
        emailService.sendLoginChangedEmail.mock.resetCalls();
    });

    const register = (name, extra = {}) => call('post', '/api/auth/register', admin.token)
        .send({ name, email: `${new mongoose.Types.ObjectId()}@example.test`, ...extra });
    const update = (id, body) => call('put', `/api/users/${id}`, admin.token).send(body);
    const preview = (body) => call('post', '/api/users/generate-username', admin.token).send(body);
    const createAccount = (name, username, extra = {}) => User.create({
        name, username, email: `${username}@example.test`, password: PASSWORD, ...extra
    });
    const stored = (id) => User.findById(id).lean();
    const login = (username, password = PASSWORD) => call('post', '/api/auth/login').send({ username, password });

    describe('criação', () => {
        test('o usuário vem do nome, sem acentos, e o enviado pelo cliente é ignorado', async () => {
            const response = await register('  João  Victor de Araújo ', { username: 'escolhido.a.dedo' });

            assert.equal(response.status, 201);
            assert.equal(response.body.user.username, 'joao.araujo');
        });

        test('homônimos recebem sufixo, mesmo criados ao mesmo tempo', async () => {
            const responses = await Promise.all([register('Ana Souza'), register('Ana Souza'), register('Ana Souza')]);

            assert.deepEqual(responses.map((response) => response.status), [201, 201, 201]);
            assert.deepEqual(responses.map((response) => response.body.user.username).sort(),
                ['ana.souza', 'ana.souza1', 'ana.souza2']);
        });

        test('nome sem letras nem números e e-mail malformado são recusados', async () => {
            const noLetters = await register('!!! ???');
            const badEmail = await register('Bia Lima', { email: 'sem-arroba' });

            assert.deepEqual([noLetters.status, badEmail.status], [400, 400]);
            assert.equal(await User.countDocuments(), 3);
        });

        test('importação aplica a mesma regra', async () => {
            await createAccount('Caio Reis', 'caio.reis');

            const response = await call('post', '/api/users/import', admin.token)
                .send({ users: [{ name: 'Caio Reis', email: 'caio.novo@example.test', username: 'outro' }] });

            assert.equal(response.body.results.success, 1);
            assert.equal((await User.findOne({ email: 'caio.novo@example.test' })).username, 'caio.reis1');
        });
    });

    describe('edição', () => {
        test('nome alterado recalcula o usuário, avisa o titular e mantém conta, sessão e histórico', async () => {
            const target = await createAccount('João Melo', 'joao.melo');
            const session = (await login('joao.melo')).body.token;

            const response = await update(target._id, { name: 'João Victor Santana', username: 'joao.escolhido' });

            assert.equal(response.status, 200);
            assert.equal(response.body.user.username, 'joao.santana');
            assert.equal((await stored(target._id)).username, 'joao.santana');
            assert.equal((await login('joao.melo')).status, 401);
            assert.equal((await login('joao.santana')).status, 200);
            assert.notEqual((await call('get', '/api/projects', session)).status, 401);
            assert.deepEqual(emailService.sendLoginChangedEmail.mock.calls.map((item) => item.arguments),
                [['joao.melo@example.test', 'joao.santana']]);
            const log = await AuditLog.findOne({ entity: 'User', action: 'UPDATE' }).lean();
            assert.equal(String(log.entityId), String(target._id));
            assert.deepEqual([log.details.old.username, log.details.new.username], ['joao.melo', 'joao.santana']);
        });

        test('nome inalterado não renomeia nem avisa, e o usuário enviado é ignorado', async () => {
            const target = await createAccount('Conta Antiga', 'login.herdado');

            const response = await update(target._id, { name: ' Conta Antiga ', username: 'outro.login', role: 'analyst' });

            assert.equal(response.status, 200);
            assert.equal((await stored(target._id)).username, 'login.herdado');
            assert.equal(emailService.sendLoginChangedEmail.mock.callCount(), 0);
        });

        test('a própria conta não conta como colisão', async () => {
            await createAccount('Ana Souza', 'ana.souza');
            const second = await createAccount('Ana Souza', 'ana.souza1');

            const response = await update(second._id, { name: 'Ana Maria Souza' });

            assert.equal(response.body.user.username, 'ana.souza1');
            assert.equal(emailService.sendLoginChangedEmail.mock.callCount(), 0);
        });

        test('renomear para o nome de outra pessoa recebe sufixo', async () => {
            await createAccount('Rui Costa', 'rui.costa');
            const target = await createAccount('Lia Nunes', 'lia.nunes');

            const response = await update(target._id, { name: 'Rui Costa' });

            assert.equal(response.body.user.username, 'rui.costa1');
        });

        test('renomeações simultâneas para o mesmo nome terminam com usuários diferentes', async () => {
            const targets = await Promise.all([createAccount('Um Dois', 'um.dois'), createAccount('Tres Quatro', 'tres.quatro')]);

            const responses = await Promise.all(targets.map((target) => update(target._id, { name: 'Eva Prado' })));

            assert.deepEqual(responses.map((response) => response.status), [200, 200]);
            assert.deepEqual(responses.map((response) => response.body.user.username).sort(), ['eva.prado', 'eva.prado1']);
        });

        test('usuário tomado entre a consulta e a gravação é recalculado sem afetar a senha nova', async (t) => {
            await createAccount('Eva Prado', 'eva.prado');
            const target = await createAccount('Um Dois', 'um.dois');
            t.mock.method(User, 'exists', async () => null, { times: 1 });

            const response = await update(target._id, { name: 'Eva Prado', password: 'Senha-sintetica-2' });

            assert.equal(response.status, 200);
            assert.equal(response.body.user.username, 'eva.prado1');
            assert.equal((await login('eva.prado1', 'Senha-sintetica-2')).status, 200);
        });

        test('e-mail alterado é gravado, relido e passa a valer na recuperação', async () => {
            const target = await createAccount('Nina Alves', 'nina.alves', {
                resetPasswordToken: 'hash-sintetico', resetPasswordExpires: Date.now() + 60000
            });

            const response = await update(target._id, { email: ' Nina.Nova@Example.test ' });
            const list = await call('get', '/api/users', admin.token);

            assert.equal(response.body.user.email, 'nina.nova@example.test');
            assert.equal(list.body.find((item) => item._id === String(target._id)).email, 'nina.nova@example.test');
            assert.equal((await stored(target._id)).resetPasswordToken, null, 'link enviado ao endereço antigo');
            await call('post', '/api/auth/forgot-password')
                .send({ username: 'nina.alves', email: 'nina.nova@example.test' });
            assert.ok((await stored(target._id)).resetPasswordToken);
        });

        test('e-mail repetido ou malformado é recusado sem alterar a conta', async () => {
            const target = await createAccount('Nina Alves', 'nina.alves');

            const duplicated = await update(target._id, { name: 'Outro Nome', email: viewer.user.email.toUpperCase() });
            const malformed = await update(target._id, { email: 'sem-arroba' });

            assert.deepEqual([duplicated.status, malformed.status], [400, 400]);
            assert.equal(duplicated.body.message, 'Este endereço de email já está cadastrado.');
            const current = await stored(target._id);
            assert.deepEqual([current.username, current.email], ['nina.alves', 'nina.alves@example.test']);
            assert.equal(emailService.sendLoginChangedEmail.mock.callCount(), 0);
        });

        test('nome sem letras nem números é recusado sem gastar a vaga de administrador', async () => {
            const second = await createAccount('Rui Costa', 'rui.costa', { role: 'admin' });

            const refused = await update(second._id, { name: '!!!', role: 'viewer' });
            const demoted = await update(second._id, { role: 'viewer' });

            assert.equal(refused.status, 400);
            assert.match(refused.body.message, /letras ou números/);
            assert.equal(demoted.status, 200);
        });

        test('conta inicial, criada sem e-mail, recebe o e-mail sem mudar o usuário', async () => {
            const { insertedId } = await User.collection.insertOne({
                name: 'Administrador', username: 'admin', password: 'hash-sintetico', role: 'viewer'
            });

            const response = await update(insertedId, { name: 'Administrador', email: 'raiz@example.test' });

            assert.equal(response.status, 200);
            assert.deepEqual([response.body.user.username, response.body.user.email], ['admin', 'raiz@example.test']);
        });
    });

    describe('sugestão', () => {
        test('antecipa o que será gravado, tratando a própria conta', async () => {
            await createAccount('Ana Souza', 'ana.souza');
            const second = await createAccount('Ana Souza', 'ana.souza1');

            const forNew = await preview({ name: 'Ana Souza' });
            const forOwner = await preview({ name: 'Ana Maria Souza', userId: second._id });
            const unchanged = await preview({ name: 'Fixture viewer', userId: viewer.user._id });
            const invalid = await preview({ name: { $ne: null }, userId: 'x' });

            assert.equal(forNew.body.username, 'ana.souza2');
            assert.equal(forOwner.body.username, 'ana.souza1');
            assert.equal(unchanged.body.username, 'fixture.viewer');
            assert.deepEqual([invalid.status, invalid.body.username], [200, '']);
        });
    });
});

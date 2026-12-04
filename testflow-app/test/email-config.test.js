const assert = require('node:assert/strict');
const { after, before, beforeEach, describe, mock, test } = require('node:test');
const { call, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const PendingEmail = require('../models/PendingEmail');
const SystemConfig = require('../models/SystemConfig');
const emailService = require('../services/emailService');

const URL = '/api/config/email';
const MASK = '********';
const SECRET = 'synthetic-smtp-secret';
const ALLOWED = ['smtp.invalid:587', 'smtp.invalid:465', 'other.invalid:587', 'relay.invalid:587',
    'env.invalid:587', '127.0.0.1:1'].join(',');
const settings = { host: 'smtp.invalid', port: '587', user: 'mailer', pass: SECRET, secure: false, from: 'mail@example.test' };

describe('configuração de e-mail', () => {
    let admin;
    let analyst;
    let viewer;

    before(async () => {
        await connectTo('testflow-test-email-config');
        ({ admin, analyst, viewer } = await createProfiles());
        process.env.SMTP_ALLOWED_HOSTS = ALLOWED;
        // Salvar não pode abrir conexão neste teste.
        mock.method(emailService, 'reloadConfig', async () => {});
    });

    after(dropAndDisconnect);

    beforeEach(async () => {
        await Promise.all([SystemConfig.deleteMany({}), PendingEmail.deleteMany({})]);
    });

    const save = (body, profile = admin) => call('put', URL, profile.token).send(body);
    const stored = async () => (await SystemConfig.findOne({ key: 'email_settings' }).lean())?.value;

    test('salvar não afirma entrega, e a leitura e a auditoria não revelam a senha', async () => {
        const saved = await save(settings);
        assert.equal(saved.status, 200);
        assert.match(saved.body.message, /não foi testado/);

        const read = await call('get', URL, admin.token);
        assert.deepEqual(read.body, { ...settings, pass: MASK });
        const audit = await AuditLog.find({ entity: 'SystemConfig' }).lean();
        assert.equal(audit.length, 1);
        assert.equal(JSON.stringify([saved.body, read.body, audit]).includes(SECRET), false);
    });

    test('a leitura devolve só os campos do formulário', async () => {
        await SystemConfig.create({ key: 'email_settings', value: { ...settings, legacy: 'x' } });

        const read = await call('get', URL, admin.token);
        assert.deepEqual(read.body, { ...settings, pass: MASK });
    });

    test('recusa campo desconhecido ou de outro tipo sem gravar', async () => {
        for (const body of [
            { ...settings, tls: { rejectUnauthorized: false } },
            { ...settings, host: { $ne: null } },
            { ...settings, secure: 'false' },
            { ...settings, port: 70000 }
        ]) {
            assert.equal((await save(body)).status, 400, JSON.stringify(body));
        }
        assert.equal(await stored(), undefined);
    });

    test('mantém a senha salva no mesmo servidor e a exige de novo quando o servidor muda', async () => {
        await save(settings);

        assert.equal((await save({ ...settings, port: 465, secure: true, pass: MASK })).status, 200);
        assert.equal((await stored()).pass, SECRET);

        for (const pass of [MASK, '', undefined]) {
            const refused = await save({ ...settings, host: 'other.invalid', pass });
            assert.equal(refused.status, 400);
            assert.match(refused.body.message, /senha novamente/);
        }
        assert.equal((await stored()).host, settings.host);

        // Sem usuário não há autenticação: a senha antiga é descartada, não enviada ao novo servidor.
        assert.equal((await save({ ...settings, host: 'relay.invalid', user: '', pass: MASK })).status, 200);
        assert.equal((await stored()).pass, undefined);
    });

    test('senha do ambiente não é copiada para o banco nem segue para outro servidor', async (t) => {
        process.env.SMTP_HOST = 'env.invalid';
        process.env.SMTP_PASS = SECRET;
        t.after(() => {
            process.env.SMTP_HOST = '';
            delete process.env.SMTP_PASS;
        });

        assert.equal((await save({ ...settings, host: 'env.invalid', pass: MASK })).status, 200);
        assert.equal((await stored()).pass, undefined);

        await SystemConfig.deleteMany({});
        assert.equal((await save({ ...settings, pass: MASK })).status, 400);
    });

    test('só aceita servidor e porta definidos pelo operador', async () => {
        for (const body of [
            { ...settings, host: '127.0.0.1', port: '6379' },
            { ...settings, port: '25' },
            { ...settings, host: 'smtp.invalid.example' }
        ]) {
            const refused = await save(body);
            assert.equal(refused.status, 400, JSON.stringify(body));
            assert.match(refused.body.message, /SMTP_ALLOWED_HOSTS/);
        }
        assert.equal(await stored(), undefined);
        assert.equal((await save({ ...settings, host: 'SMTP.invalid', port: 465 })).status, 200);
    });

    test('sem a lista, só o servidor e a porta do ambiente são aceitos', async (t) => {
        process.env.SMTP_ALLOWED_HOSTS = '';
        t.after(() => {
            process.env.SMTP_ALLOWED_HOSTS = ALLOWED;
            process.env.SMTP_HOST = '';
            delete process.env.SMTP_PORT;
        });

        assert.equal((await save(settings)).status, 400);

        process.env.SMTP_HOST = 'env.invalid';
        process.env.SMTP_PORT = '2525';
        assert.equal((await save({ ...settings, host: 'env.invalid', port: '587' })).status, 400);
        assert.equal((await save({ ...settings, host: 'env.invalid', port: '2525' })).status, 200);
    });

    test('teste com servidor salvo fora da lista responde 400 sem conectar', async (t) => {
        await SystemConfig.create({ key: 'email_settings', value: { ...settings, host: '127.0.0.1', port: '6379' } });
        const transport = t.mock.method(require('nodemailer'), 'createTransport');

        const response = await call('post', `${URL}/test`, admin.token).send({});

        assert.equal(response.status, 400);
        assert.equal(response.body.result, 'not_allowed');
        assert.equal(transport.mock.callCount(), 0);
    });

    test('falha de conexão no teste não devolve detalhe de rede', async () => {
        await SystemConfig.create({ key: 'email_settings', value: { ...settings, host: '127.0.0.1', port: 1 } });

        const response = await call('post', `${URL}/test`, admin.token).send({});

        assert.equal(response.status, 422);
        assert.deepEqual(Object.keys(response.body).sort(), ['message', 'result']);
        assert.equal(response.body.result, 'connection');
        assert.doesNotMatch(JSON.stringify(response.body), /127\.0\.0\.1|ECONN|ESOCKET/);
    });

    test('só o administrador envia o teste, e só para o próprio e-mail', async (t) => {
        const send = t.mock.method(emailService, 'sendTestEmail', async () => 'accepted');

        for (const [profile, status] of [[undefined, 401], [analyst, 403], [viewer, 403]]) {
            assert.equal((await call('post', `${URL}/test`, profile?.token).send({})).status, status);
        }
        assert.equal((await call('post', `${URL}/test`, admin.token).send({ to: 'other@example.test' })).status, 400);
        assert.equal(send.mock.callCount(), 0);

        const response = await call('post', `${URL}/test`, admin.token).send({});
        assert.equal(response.status, 200);
        assert.equal(response.body.result, 'accepted');
        assert.match(response.body.message, /não é garantida/);
        assert.deepEqual(send.mock.calls[0].arguments, [admin.user.email]);
    });

    test('cada falha do teste tem resultado e mensagem próprios', async (t) => {
        let result;
        t.mock.method(emailService, 'sendTestEmail', async () => result);
        const messages = new Set();

        for (result of ['not_configured', 'tls', 'auth', 'connection', 'rejected']) {
            const response = await call('post', `${URL}/test`, admin.token).send({});
            assert.equal(response.status, 422, result);
            assert.equal(response.body.result, result);
            messages.add(response.body.message);
        }
        assert.equal(messages.size, 5);
    });

    test('mensagem enviada pela fila não fica armazenada', async () => {
        await SystemConfig.create({ key: 'email_settings', value: settings });
        const message = { to: 'to@example.test', subject: 'Assunto', html: '<a href="https://example.test/x">x</a>' };
        await PendingEmail.create([message, { ...message, status: 'sent' }]);
        const nodemailer = require('nodemailer');
        const transport = mock.method(nodemailer, 'createTransport', () => ({ sendMail: async () => {} }));

        try {
            await emailService.processQueue();
        } finally {
            transport.mock.restore();
        }

        assert.equal(await PendingEmail.countDocuments(), 0);
    });
});

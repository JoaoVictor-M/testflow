const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { after, before, beforeEach, describe, mock, test } = require('node:test');
const { call, createProfiles } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const nodemailer = require('nodemailer');
const PendingEmail = require('../models/PendingEmail');
const SystemConfig = require('../models/SystemConfig');
const User = require('../models/User');
const emailService = require('../services/emailService');
const { logger } = require('../utils/logger');

const MINUTE = 60000;
const TO = 'to@example.test';
const settings = { host: 'smtp.invalid', port: 587, secure: false, from: 'mail@example.test' };
const ago = (ms) => new Date(Date.now() - ms);
const message = (fields = {}) => ({ to: TO, subject: 'Assunto', html: '<p>corpo</p>', ...fields });

describe('fila de e-mails', () => {
    let admin;
    let sent;
    let hosts;
    let smtp;

    const configure = (host = settings.host) => SystemConfig.updateOne(
        { key: 'email_settings' }, { value: { ...settings, host } }, { upsert: true });
    const queued = () => PendingEmail.find({}).lean();
    const makeDue = () => PendingEmail.updateMany({}, { nextAttemptAt: ago(1000) });
    const reset = (token) => message({ type: 'reset', html: `<a href="https://app.example.test/reset-password/${token}">x</a>` });
    const issueToken = (token, expiresAt = new Date(Date.now() + MINUTE)) => User.updateOne({ _id: admin.user._id }, {
        resetPasswordToken: createHash('sha256').update(token).digest('hex'), resetPasswordExpires: expiresAt
    });

    before(async () => {
        await connectTo('testflow-test-email-queue');
        ({ admin } = await createProfiles());
        emailService.sendLoginChangedEmail.mock.restore();
        process.env.SMTP_ALLOWED_HOSTS = 'smtp.invalid:587,other.invalid:587';
        for (const level of ['info', 'warn', 'error']) mock.method(logger, level, () => {});
        mock.method(nodemailer, 'createTransport', (options) => ({
            sendMail: async (mail) => {
                await smtp(mail);
                sent.push(mail);
                hosts.push(options.host);
            }
        }));
    });

    after(dropAndDisconnect);

    beforeEach(async () => {
        sent = [];
        hosts = [];
        smtp = async () => {};
        await Promise.all([SystemConfig.deleteMany({}), PendingEmail.deleteMany({})]);
        await configure();
    });

    const fail = () => { smtp = async () => { throw new Error('indisponível'); }; };

    test('dois workers ao mesmo tempo enviam cada mensagem uma vez só', async () => {
        await PendingEmail.create(Array.from({ length: 6 }, (_, index) => message({ subject: `m${index}` })));
        smtp = () => delay(20);

        await Promise.all([emailService.processQueue(), emailService.processQueue()]);

        assert.deepEqual(sent.map(({ subject }) => subject).sort(), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
        assert.deepEqual(await queued(), []);
    });

    test('mensagem reservada por um worker que caiu só é retomada quando a reserva expira', async () => {
        await PendingEmail.create(message({ claimId: 'morto', attempts: 1, nextAttemptAt: new Date(Date.now() + MINUTE) }));

        await emailService.processQueue();
        assert.equal(sent.length, 0);

        await makeDue();
        await emailService.processQueue();
        assert.equal(sent.length, 1);
        assert.deepEqual(await queued(), []);
    });

    test('a mensagem é gravada e reservada antes de ir ao servidor', async () => {
        let duringSend;
        smtp = async () => {
            [duringSend] = await queued();
            await emailService.processQueue();
        };

        assert.equal(await emailService.sendLoginChangedEmail(TO, 'novo.login'), 'accepted');

        assert.equal(sent.length, 1);
        assert.ok(duringSend.claimId);
        assert.ok(duringSend.nextAttemptAt > new Date());
        assert.deepEqual(await queued(), []);
    });

    test('se o banco falhar depois do aceite, a mensagem é reenviada ao fim da reserva', async (t) => {
        const removal = t.mock.method(PendingEmail, 'deleteOne', async () => { throw new Error('banco fora'); });

        assert.equal(await emailService.sendLoginChangedEmail(TO, 'novo.login'), 'accepted');
        removal.mock.restore();
        await emailService.processQueue();
        assert.equal(sent.length, 1);

        await makeDue();
        await emailService.processQueue();
        assert.equal(sent.length, 2);
    });

    test('falha espera cada vez mais antes de nova tentativa e desiste no limite', async () => {
        fail();
        assert.equal(await emailService.sendLoginChangedEmail(TO, 'novo.login'), 'pending');

        const waits = [];
        for (let attempt = 1; attempt < 6; attempt += 1) {
            const [entry] = await queued();
            assert.equal(entry.attempts, attempt);
            assert.equal(entry.claimId, undefined);
            waits.push(Math.round((entry.nextAttemptAt - Date.now()) / MINUTE));
            await emailService.processQueue();
            assert.equal((await queued())[0].attempts, attempt, 'não tenta antes da hora');
            await makeDue();
            await emailService.processQueue();
        }

        assert.deepEqual(waits, [1, 5, 30, 120, 720]);
        assert.deepEqual(await queued(), []);
    });

    test('sem servidor utilizável a mensagem fica pendente sem gastar tentativa', async () => {
        await SystemConfig.deleteMany({});

        assert.equal(await emailService.sendLoginChangedEmail(TO, 'novo.login'), 'pending');
        await emailService.processQueue();

        const [entry] = await queued();
        assert.equal(entry.attempts, 0);
        await configure();
        await emailService.processQueue();
        assert.equal(sent.length, 1);
    });

    test('redefinição com mais de uma hora e mensagem com mais de sete dias saem sem envio', async () => {
        await issueToken('a'.repeat(64));
        await PendingEmail.create([
            { ...reset('a'.repeat(64)), createdAt: ago(61 * MINUTE) },
            message({ createdAt: ago(8 * 24 * 60 * MINUTE) }),
            message({ subject: 'recente', createdAt: ago(6 * 24 * 60 * MINUTE) })
        ]);

        await emailService.processQueue();

        assert.deepEqual(sent.map(({ subject }) => subject), ['recente']);
        assert.deepEqual(await queued(), []);
    });

    test('mensagem que vence depois da limpeza e antes da reserva não é enviada', async () => {
        const token = 'e'.repeat(64);
        await issueToken(token);
        await PendingEmail.create([
            message({ subject: 'primeira', nextAttemptAt: ago(3000) }),
            { ...reset(token), subject: 'redefinição', nextAttemptAt: ago(2000) },
            message({ subject: 'antiga', nextAttemptAt: ago(2000) })
        ]);
        // As outras duas vencem enquanto a primeira está em envio.
        smtp = async () => {
            await PendingEmail.updateOne({ subject: 'redefinição' }, { createdAt: ago(61 * MINUTE) });
            await PendingEmail.updateOne({ subject: 'antiga' }, { createdAt: ago(8 * 24 * 60 * MINUTE) });
        };

        await emailService.processQueue();

        assert.deepEqual(sent.map(({ subject }) => subject), ['primeira']);
        await emailService.processQueue();
        assert.deepEqual(await queued(), []);
    });

    test('link que não abre mais a conta não é reenviado; o vigente é, mesmo em registro antigo', async () => {
        const valid = 'b'.repeat(64);
        await issueToken(valid);
        await PendingEmail.collection.insertMany([
            { ...reset('c'.repeat(64)), status: 'pending', attempts: 0, createdAt: new Date() },
            { ...reset(valid), status: 'failed', attempts: 2, createdAt: new Date() },
            { ...message({ type: 'invite' }), status: 'pending', attempts: 0, createdAt: new Date() }
        ]);

        await emailService.processQueue();

        assert.deepEqual(sent.map(({ html }) => html), [reset(valid).html]);
        assert.deepEqual(await queued(), []);

        await issueToken(valid, ago(1000));
        await PendingEmail.create(reset(valid));
        await emailService.processQueue();
        assert.equal(sent.length, 1);
    });

    test('mudança de configuração feita por outro processo vale no envio seguinte', async () => {
        await emailService.sendLoginChangedEmail(TO, 'um');
        await configure('other.invalid');
        await emailService.sendLoginChangedEmail(TO, 'dois');

        assert.deepEqual(hosts, ['smtp.invalid', 'other.invalid']);
    });

    test('salvar a configuração antecipa o que aguardava, sem tomar o que está em envio', async () => {
        const later = new Date(Date.now() + 30 * MINUTE);
        await PendingEmail.create([
            message({ subject: 'aguardando', attempts: 2, nextAttemptAt: later }),
            message({ subject: 'em envio', attempts: 1, claimId: 'outro', nextAttemptAt: later })
        ]);

        await emailService.flushQueue();

        assert.deepEqual(sent.map(({ subject }) => subject), ['aguardando']);
    });

    test('o worker processa a fila periodicamente até ser parado', async () => {
        await PendingEmail.create(message());

        const stop = emailService.startQueueWorker(10);
        for (let wait = 0; wait < 100 && sent.length === 0; wait += 1) await delay(20);
        stop();
        await delay(100);
        await PendingEmail.create(message({ subject: 'depois de parar' }));
        await delay(100);

        assert.equal(sent.length, 1);
    });

    test('a criação de conta informa o que aconteceu com o convite', async () => {
        const cases = [
            [async () => 'accepted', 'accepted', /aceitou o convite.*não é garantida/],
            [async () => 'pending', 'pending', /pendente/],
            [async () => { throw new Error('banco fora'); }, 'failed', /não pôde ser preparado/]
        ];

        for (const [index, [send, invite, text]] of cases.entries()) {
            emailService.sendInviteEmail.mock.mockImplementation(send);
            const response = await call('post', '/api/auth/register', admin.token)
                .send({ name: `Convidada ${index}`, email: `convite${index}@example.test`, role: 'viewer' });

            assert.equal(response.status, 201);
            assert.equal(response.body.invite, invite);
            assert.match(response.body.message, text);
        }
    });
});

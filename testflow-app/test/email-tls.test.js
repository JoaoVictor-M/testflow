const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { after, afterEach, before, describe, mock, test } = require('node:test');
const { promisify } = require('node:util');
const SystemConfig = require('../models/SystemConfig');
const PendingEmail = require('../models/PendingEmail');
const { logger } = require('../utils/logger');
const { createCertificates, startSmtpServer } = require('./support/smtp');
const { sendResetPasswordEmail, sendTestEmail } = require('../services/emailService');

const RECIPIENT = 'recipient@example.test';
const credentials = { user: 'synthetic-user', pass: 'synthetic-secret', from: 'sender@example.test' };

describe('conexão SMTP', () => {
    let certificates;
    let server;
    let settings;
    const queued = [];

    before(() => {
        certificates = createCertificates();
        mock.method(SystemConfig, 'findOne', async () => (settings ? { value: settings } : null));
        mock.method(PendingEmail, 'create', async (email) => queued.push(email));
        for (const level of ['info', 'warn', 'error']) mock.method(logger, level, () => {});
    });

    after(() => {
        mock.restoreAll();
        certificates.cleanup();
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
        settings = undefined;
        queued.length = 0;
    });

    const serve = async (options = {}) => {
        server = await startSmtpServer({ certificates, ...options });
        settings = { host: '127.0.0.1', port: server.port, secure: false, ...credentials };
        process.env.SMTP_ALLOWED_HOSTS = `127.0.0.1:${server.port}`;
    };

    const sent = (command) => server.commands.filter(({ line }) => line.startsWith(command));

    test('não entrega credencial nem mensagem a um certificado em que não confia', async () => {
        await serve();

        assert.equal(await sendTestEmail(RECIPIENT), 'tls');
        await sendResetPasswordEmail(RECIPIENT, 'Test User', 'https://example.test/reset');

        assert.equal(queued.length, 1);
        assert.deepEqual([...sent('AUTH'), ...sent('MAIL')], []);
    });

    test('exige STARTTLS: servidor sem criptografia não recebe credencial nem mensagem', async () => {
        await serve({ startTls: false });

        assert.equal(await sendTestEmail(RECIPIENT), 'tls');
        assert.deepEqual([...sent('AUTH'), ...sent('MAIL')], []);
    });

    // NODE_EXTRA_CA_CERTS só é lida na partida do Node: o envio de teste roda em outro processo.
    const sendTrustingCa = async () => {
        const script = `
            const SystemConfig = require('./models/SystemConfig');
            SystemConfig.findOne = async () => ({ value: ${JSON.stringify(settings)} });
            const { logger } = require('./utils/logger');
            logger.info = logger.error = () => {};
            require('./services/emailService').sendTestEmail('${RECIPIENT}').then((result) => process.stdout.write(result));
        `;
        const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
            cwd: path.resolve(__dirname, '..'),
            env: { ...process.env, NODE_EXTRA_CA_CERTS: certificates.caFile }
        });
        return stdout;
    };

    test('aceita o certificado assinado pela CA corporativa informada ao processo', async () => {
        await serve();

        assert.equal(await sendTrustingCa(), 'accepted');
        for (const command of ['AUTH', 'MAIL', 'DATA']) {
            assert.deepEqual(sent(command).map(({ secured }) => secured), [true], command);
        }
    });

    test('distingue usuário ou senha recusados', async () => {
        await serve({ rejectAuth: true });

        assert.equal(await sendTrustingCa(), 'auth');
        assert.deepEqual(sent('MAIL'), []);
    });

    test('distingue servidor não configurado e servidor inalcançável', async () => {
        assert.equal(await sendTestEmail(RECIPIENT), 'not_configured');

        await serve();
        await server.close();
        assert.equal(await sendTestEmail(RECIPIENT), 'connection');
    });
});

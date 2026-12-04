const assert = require('node:assert/strict');
const { test } = require('node:test');
const nodemailer = require('nodemailer');
const SystemConfig = require('../models/SystemConfig');
const PendingEmail = require('../models/PendingEmail');
const { logger, createLogger } = require('../utils/logger');

test('SMTP desativa depuração e não registra destinatário, link, credencial ou HTML', async (t) => {
    const lines = [];
    const log = createLogger((line) => lines.push(line));
    for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, log[level]);
    process.env.SMTP_ALLOWED_HOSTS = 'smtp.invalid:587';
    t.mock.method(SystemConfig, 'findOne', async () => ({ value: {
        host: 'smtp.invalid', user: 'synthetic-user', pass: 'synthetic-secret', from: 'from@example.test',
    } }));
    let options;
    t.mock.method(nodemailer, 'createTransport', (settings) => {
        options = settings;
        return { sendMail: async () => { throw new Error('synthetic-secret synthetic-link synthetic-html'); } };
    });
    t.mock.method(PendingEmail, 'create', async () => {});
    const { sendInviteEmail } = require('../services/emailService');
    await sendInviteEmail('to@example.test', 'synthetic-user', 'Synthetic', 'https://example.test/synthetic-link');
    assert.equal(options.logger, false);
    assert.equal(options.debug, false);
    for (const secret of ['synthetic-secret', 'synthetic-link', 'synthetic-html', 'to@example.test', 'synthetic-user']) {
        assert.equal(lines.join('').includes(secret), false);
    }
});

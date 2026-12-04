const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const nodemailer = require('nodemailer');
const SystemConfig = require('../models/SystemConfig');
const { fakeQueue } = require('./support/queue');

test('email service sends invitations and resets with the upgraded mailer, and queues failures', async (t) => {
    const messages = [];
    const settings = {
        host: 'smtp.example.test', port: 587, secure: false,
        user: 'smtp-user', pass: 'fixture-only', from: 'sender@example.test'
    };
    process.env.SMTP_ALLOWED_HOSTS = `${settings.host}:${settings.port}`;
    t.mock.method(SystemConfig, 'findOne', async () => ({ value: settings }));
    const queued = fakeQueue(t.mock);
    t.mock.method(fs, 'appendFile', (_path, _message, callback) => callback(null));
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});

    const createTransport = nodemailer.createTransport.bind(nodemailer);
    let unavailable = false;
    t.mock.method(nodemailer, 'createTransport', (options, defaults) => {
        assert.equal(options.host, settings.host);
        assert.equal(options.port, settings.port);
        assert.equal(options.secure, settings.secure);
        assert.deepEqual(options.auth, { user: settings.user, pass: settings.pass });
        assert.equal(defaults.from, settings.from);
        // Compose real MIME messages without sending to an external SMTP server.
        const transport = createTransport({ streamTransport: true, buffer: true }, defaults);
        const sendMail = transport.sendMail.bind(transport);
        t.mock.method(transport, 'sendMail', async (message) => {
            if (unavailable) throw new Error('SMTP unavailable');
            const result = await sendMail(message);
            messages.push({ message, result });
            return result;
        });
        return transport;
    });

    const { sendInviteEmail, sendResetPasswordEmail } = require('../services/emailService');
    await sendInviteEmail('recipient@example.test', 'tester', 'Test User', 'https://example.test/setup');
    await sendResetPasswordEmail('recipient@example.test', 'Test User', 'https://example.test/reset');

    assert.equal(messages.length, 2);
    assert.equal(queued.length, 0);
    for (const { message, result } of messages) {
        assert.deepEqual(result.envelope, {
            from: settings.from, to: ['recipient@example.test']
        });
        assert.ok(Buffer.isBuffer(result.message));
        assert.match(result.message.toString(), /Content-Type: text\/html/);
        assert.match(message.html, /https:\/\/example\.test\/(setup|reset)/);
    }

    unavailable = true;
    await sendResetPasswordEmail('recipient@example.test', 'Test User', 'https://example.test/reset');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].status, 'failed');
    assert.equal(queued[0].type, 'reset');
    assert.equal(queued[0].errorLog, 'SMTP unavailable');
});

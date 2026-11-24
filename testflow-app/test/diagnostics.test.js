const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { classifyFailure, diagnosticError, resolveRequestId, writeDiagnostic } = require('../utils/diagnostics');
const { createLogger, runWithRequestId } = require('../utils/logger');
const uploadDiagnostics = require('../middleware/uploadDiagnostics');

test('classifica por tipos/códigos conhecidos, sem interpretar a mensagem', () => {
    for (const [error, category] of [
        [diagnosticError('validation'), 'validation'],
        [{ name: 'MulterError', code: 'LIMIT_FILE_SIZE' }, 'validation'],
        [{ name: 'ValidationError' }, 'validation'],
        [{ code: 'ECONNRESET' }, 'transport'],
        [{ code: 'ETIMEDOUT' }, 'transport'],
        [{ code: 'ENOSPC' }, 'file'],
        [{ code: 'EACCES' }, 'file'],
        [{ name: 'MongoServerError', code: 11000 }, 'database'],
        [{ name: 'MongooseServerSelectionError' }, 'database'],
        [new Error('ENOSPC password=private'), 'internal'],
        [null, 'internal'],
    ]) assert.equal(classifyFailure(error).category, category);
    assert.equal(classifyFailure({ code: 'LIMIT_FILE_SIZE' }).status, 413);
});

test('correlação aceita apenas o formato limitado já usado pelo proxy', () => {
    assert.equal(resolveRequestId('proxy-123456'), 'proxy-123456');
    for (const id of ['', 'token with spaces', 'x'.repeat(65), undefined]) {
        assert.match(resolveRequestId(id), /^[a-f0-9-]{36}$/);
    }
});

test('evento usa projeção fechada e correlação mesmo após espera assíncrona', async () => {
    const lines = [];
    const log = createLogger((line) => lines.push(line));
    await runWithRequestId('upload-123456', async () => {
        await new Promise((resolve) => setImmediate(resolve));
        writeDiagnostic('evidence.upload', {
            category: 'file', status: 500, durationMs: 12, sizeBytes: 6, mimeType: 'text/plain',
            password: 'private', token: 'private', smtp: 'private', html: 'private',
            payload: Buffer.from('private'), filename: 'private', path: '/private',
            error: new Error('private'), requestId: 'forged',
        }, log);
    });
    const event = JSON.parse(lines[0]);
    assert.equal(event.requestId, 'upload-123456');
    assert.equal(event.stream, 'diagnostic');
    assert.equal(event.operation, 'evidence.upload');
    assert.equal(event.category, 'file');
    assert.equal(event.status, 500);
    assert.equal(event.result, 'failure');
    assert.equal(event.sizeBytes, 6);
    assert.equal(event.mimeType, 'text/plain');
    assert.equal(lines[0].includes('private'), false);
    assert.equal(lines[0].includes('forged'), false);
});

test('valores arbitrários não entram nos campos de diagnóstico', () => {
    const lines = [];
    writeDiagnostic('private', {
        category: 'private', status: 'private', durationMs: Infinity,
        sizeBytes: -1, mimeType: 'private',
    }, createLogger((line) => lines.push(line)));
    const event = JSON.parse(lines[0]);
    assert.equal(event.operation, 'unknown');
    assert.equal(event.category, 'internal');
    assert.equal(event.status, 500);
    assert.equal(event.sizeBytes, undefined);
    assert.equal(event.durationMs, undefined);
    assert.equal(event.mimeType, undefined);
    assert.equal(lines[0].includes('private'), false);
});

test('encerramento prematuro emite um único evento de transporte', (t) => {
    const { logger } = require('../utils/logger');
    const calls = [];
    t.mock.method(logger, 'warn', (msg, fields) => calls.push(fields));
    const res = Object.assign(new EventEmitter(), { locals: {}, statusCode: 200 });
    uploadDiagnostics({ file: undefined }, res, () => {});
    res.emit('close');
    res.emit('finish');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].category, 'transport');
    assert.equal(calls[0].status, 499);
});

test('redação protege SMTP e conteúdo mesmo em campos aninhados', () => {
    const lines = [];
    createLogger((line) => lines.push(line)).info('evento', {
        nested: { smtp: { host: 'private' }, html: 'private', payload: 'private', body: 'private' },
    });
    assert.equal(lines[0].includes('private'), false);
});

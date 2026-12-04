const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, test } = require('node:test');
const { call, createEvidenceTracker, createProfiles, evidenceRoot } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const { logger, createLogger } = require('../utils/logger');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const AuditLog = require('../models/AuditLog');

describe('diagnóstico sintético de upload', () => {
    let analyst;
    let viewer;
    let demanda;
    const evidence = createEvidenceTracker();
    before(async () => {
        await connectTo('testflow-test-upload-diagnostics');
        ({ analyst, viewer } = await createProfiles());
        const project = await Project.create({ title: 'Synthetic diagnostics' });
        demanda = await Demanda.create({ demandaId: evidence.prefix, nome: 'Synthetic', project: project._id });
        evidence.track(path.join(evidenceRoot, String(demanda._id)));
    });
    after(async () => { evidence.cleanup(); await dropAndDisconnect(); });

    const capture = (t) => {
        const lines = [];
        const log = createLogger((line) => lines.push(line));
        for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, log[level]);
        return lines;
    };
    const upload = (name = 'synthetic.txt', content = 'synthetic-payload', mime = 'text/plain') =>
        call('post', `/api/demandas/${demanda._id}/evidence`, analyst.token)
            .set('X-Request-Id', 'synthetic-upload-001')
            .attach('file', Buffer.from(content), { filename: name, contentType: mime });
    const eventOf = (lines) => {
        const events = lines.map((line) => JSON.parse(line)).filter((event) => event.operation === 'evidence.upload');
        assert.equal(events.length, 1);
        assert.equal(events[0].requestId, 'synthetic-upload-001');
        return events[0];
    };

    test('sucesso registra tamanho/tipo/status sem payload, separado da trilha de auditoria', async (t) => {
        const lines = capture(t);
        const response = await upload();
        assert.equal(response.status, 201);
        const event = eventOf(lines);
        assert.equal(event.category, 'none');
        assert.equal(event.status, 201);
        assert.equal(event.sizeBytes, Buffer.byteLength('synthetic-payload'));
        assert.equal(event.mimeType, 'text/plain');
        assert.equal(lines.join('').includes('synthetic-payload'), false);
        assert.equal(lines.join('').includes('synthetic.txt'), false);
        // A trilha recebe só o evento de negócio: o diagnóstico não vira registro nem leva conteúdo.
        const audit = await AuditLog.find().lean();
        assert.deepEqual(audit.map((entry) => [entry.action, entry.entity]), [['CREATE', 'Evidence']]);
        assert.equal(JSON.stringify(audit).includes('synthetic-payload'), false);
    });

    test('tipo recusado tem resposta segura e categoria de validação', async (t) => {
        const lines = capture(t);
        const response = await upload('synthetic.txt', 'synthetic-payload', 'text/x-private');
        assert.equal(response.status, 400);
        assert.equal(response.body.requestId, response.headers['x-request-id']);
        assert.equal(eventOf(lines).category, 'validation');
        assert.equal(JSON.stringify(response.body).includes('text/x-private'), false);
        assert.equal(lines.join('').includes('text/x-private'), false);
    });

    test('ausência de arquivo retorna falha de validação correlacionada', async (t) => {
        const lines = capture(t);
        const response = await call('post', `/api/demandas/${demanda._id}/evidence`, analyst.token)
            .set('X-Request-Id', 'synthetic-upload-001');
        assert.equal(response.status, 400);
        assert.equal(response.body.requestId, response.headers['x-request-id']);
        assert.equal(eventOf(lines).category, 'validation');
    });

    test('limite de 50 MiB rejeita excesso e preserva arquivos já concluídos', async (t) => {
        const lines = capture(t);
        const previous = await Demanda.findById(demanda._id).lean();
        const response = await upload('large.txt', Buffer.alloc(50 * 1024 * 1024 + 1, 'x'));
        assert.equal(response.status, 413);
        assert.equal(eventOf(lines).category, 'validation');
        const current = await Demanda.findById(demanda._id).lean();
        assert.deepEqual(current.evidences, previous.evidences);
        assert.ok(previous.evidences.length > 0);
        for (const file of previous.evidences) {
            const stored = path.join(evidenceRoot, String(demanda._id), file.filename);
            assert.equal(fs.existsSync(stored), true); // eslint-disable-line security/detect-non-literal-fs-filename
        }
    });

    test('diagnóstico não permite upload anônimo ou de visualizador', async (t) => {
        const lines = capture(t);
        const anonymous = await call('post', `/api/demandas/${demanda._id}/evidence`);
        const forbidden = await call('post', `/api/demandas/${demanda._id}/evidence`, viewer.token);
        assert.deepEqual([anonymous.status, forbidden.status], [401, 403]);
        assert.equal(lines.some((line) => JSON.parse(line).operation === 'evidence.upload'), false);
    });

    test('falha no diretório responde sem pendurar callback e sem expor caminho', async (t) => {
        const lines = capture(t);
        // Demanda inédita força a criação do diretório imutável pelo Multer.
        const fresh = await Demanda.create({ demandaId: `${evidence.prefix}F`, nome: 'Fresh', project: demanda.project });
        evidence.track(path.join(evidenceRoot, String(fresh._id)));
        t.mock.method(fs, 'mkdirSync', () => { throw Object.assign(new Error('/private SMTP password'), { code: 'ENOSPC' }); });
        const response = await call('post', `/api/demandas/${fresh._id}/evidence`, analyst.token)
            .set('X-Request-Id', 'synthetic-upload-001')
            .attach('file', Buffer.from('synthetic-payload'), { filename: 'synthetic.txt', contentType: 'text/plain' });
        assert.equal(response.status, 500);
        assert.equal(eventOf(lines).category, 'file');
        assert.equal(JSON.stringify(response.body).includes('/private'), false);
        assert.equal(lines.join('').includes('/private'), false);
    });

    for (const [name, error, category] of [
        ['banco', Object.assign(new Error('private database'), { name: 'MongoServerError' }), 'database'],
        ['interno', new Error('private internal'), 'internal'],
    ]) test(`falha de ${name} retorna erro estável correlacionado`, async (t) => {
        const lines = capture(t);
        t.mock.method(Demanda, 'findById', () => { throw error; });
        const response = await upload();
        assert.equal(response.status, 500);
        assert.equal(response.body.requestId, response.headers['x-request-id']);
        assert.equal(eventOf(lines).category, category);
        assert.equal(JSON.stringify(response.body).includes('private'), false);
        assert.equal(lines.join('').includes('private'), false);
    });
});

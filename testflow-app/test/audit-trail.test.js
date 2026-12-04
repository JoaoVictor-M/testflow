const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');
const mongoose = require('mongoose');

// O servidor lê o caminho da allowlist ao ser carregado: nunca o arquivo do checkout.
const allowlistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-allowlist-'));
process.env.ALLOWLIST_PATH = path.join(allowlistDir, 'allowlist.json');

const { call, createCatalog, createEvidenceTracker, createProfiles, evidenceRoot, tokenFor } = require('./support/api');
const { connectTo, dropAndDisconnect } = require('./support/database');
const AuditLog = require('../models/AuditLog');
const { logAllowlistChange } = require('../services/auditService');
const Demanda = require('../models/Demanda');
const Project = require('../models/Project');
const User = require('../models/User');
const { logger } = require('../utils/logger');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('trilha de auditoria', () => {
    const evidence = createEvidenceTracker();
    let admin;
    let analyst;

    before(async () => {
        await connectTo('testflow-test-audit-trail');
        ({ admin, analyst } = await createProfiles());
    });

    after(async () => {
        evidence.cleanup();
        fs.rmSync(allowlistDir, { recursive: true, force: true });
        await dropAndDisconnect();
    });

    beforeEach(() => AuditLog.deleteMany({}));

    const listAudit = async (query = '') => (await call('get', `/api/audit${query}`, admin.token)).body.data;
    const saveAllowlist = (body, token = admin.token) => call('post', '/api/config/allowlist', token).send(body);

    test('mudança da allowlist registra autor, antes e depois', async () => {
        await saveAllowlist({ 'Jira v2.0': 'https://jira.example.test/browse/' });
        await AuditLog.deleteMany({});

        const response = await saveAllowlist({ Mantis: 'https://mantis.example.test/view.php?id=' });

        assert.equal(response.status, 200);
        const [entry, ...rest] = await listAudit('?menu=Allowlist');
        assert.equal(rest.length, 0);
        assert.equal(entry.action, 'UPDATE');
        assert.deepEqual(entry.actor, { name: 'Fixture admin', username: 'fixture.admin' });
        assert.deepEqual(entry.details.old, { 'Jira v2.0': 'https://jira.example.test/browse/' });
        assert.deepEqual(entry.details.new, { Mantis: 'https://mantis.example.test/view.php?***' });
    });

    // O catálogo já recusa credencial e fragmento; o registro mascara de novo porque o valor
    // anterior pode vir de uma lista legada migrada sem essa validação.
    test('credencial, parâmetros e fragmento da URL não entram no registro', async () => {
        const account = await User.findOne({ username: 'fixture.admin' }).lean();
        const author = { userId: String(account._id), name: account.name, username: account.username };
        const legacy = {
            Mantis: 'https://bot:segredo-sintetico@mantis.example.test/view.php?id=',
            Consulta: 'https://a.example.test/x?token=segredo-sintetico',
            Fragmento: 'https://b.example.test/x#access_token=segredo-sintetico',
            Outro: { senha: 'segredo-sintetico' }
        };

        await logAllowlistChange(author, legacy, {});

        const [entry] = await AuditLog.find({ entity: 'Allowlist' }).lean();
        assert.deepEqual(entry.details.old, {
            Mantis: 'https://***@mantis.example.test/view.php?***',
            Consulta: 'https://a.example.test/x?***',
            Fragmento: 'https://b.example.test/x#***',
            Outro: '[valor não textual]'
        });
        assert.equal(JSON.stringify(entry).includes('segredo-sintetico'), false);
    });

    test('allowlist recusada não gera registro', async () => {
        assert.equal((await saveAllowlist({ x: 'https://example.test/' }, analyst.token)).status, 403);
        assert.equal(await AuditLog.countDocuments(), 0);
    });

    test('envio e exclusão de evidência registram nome, tipo e tamanho, sem caminho nem conteúdo', async () => {
        const { demanda } = await createCatalog('evidencia');
        evidence.track(path.join(evidenceRoot, String(demanda._id)));
        await Demanda.updateOne({ _id: demanda._id }, { status: 'Testado' });
        const url = `/api/demandas/${demanda._id}/evidence`;

        const uploaded = await call('post', url, analyst.token).attach('file', PNG, 'tela.png');
        assert.equal(uploaded.status, 201);
        const [stored] = uploaded.body.evidences;
        const removed = await call('delete', `${url}/${stored._id}`, analyst.token);
        assert.equal(removed.status, 200);

        const entries = await AuditLog.find({ entity: 'Evidence' }).sort({ createdAt: 1 }).lean();
        assert.deepEqual(entries.map((entry) => [entry.action, String(entry.entityId)]),
            [['CREATE', stored._id], ['DELETE', stored._id]]);
        const metadata = { name: 'tela.png', mimetype: 'image/png', size: PNG.length, demanda: String(demanda._id) };
        assert.deepEqual(JSON.parse(JSON.stringify(entries[0].details.new)), metadata);
        assert.deepEqual(JSON.parse(JSON.stringify(entries[1].details.old)), metadata);
        assert.match(entries[1].details.summary, /Demanda evidencia.*Pendente/);
        assert.equal(JSON.stringify(entries).includes(stored.filename), false);
    });

    test('renomear ou excluir o autor não muda quem aparece no registro', async () => {
        const author = await User.create({
            name: 'Autora Original', username: 'autora.original', email: 'autora@example.test',
            password: 'senha-sintetica-1', role: 'analyst'
        });
        const created = await call('post', '/api/projects', tokenFor(author)).send({ title: 'Projeto da autora' });
        assert.equal(created.status, 201);
        const original = { name: 'Autora Original', username: 'autora.original' };

        await User.updateOne({ _id: author._id }, { name: 'Outro Nome', username: 'outro.nome' });
        assert.deepEqual((await listAudit())[0].actor, original);

        await User.deleteOne({ _id: author._id });
        const [entry] = await listAudit();
        assert.deepEqual(entry.actor, original);
        assert.equal(entry.user, null);
    });

    for (const [change, mutate] of [
        ['excluída', (id) => User.deleteOne({ _id: id })],
        ['renomeada', (id) => User.updateOne({ _id: id }, { name: 'Outro Nome', username: 'outro.nome' })]
    ]) {
        test(`conta ${change} durante a requisição mantém o autor autenticado no registro`, async (t) => {
            const slug = `durante.${change === 'excluída' ? 'exclusao' : 'renomeacao'}`;
            const author = await User.create({
                name: 'Autora Original', username: slug, email: `${slug}@example.test`,
                password: 'senha-sintetica-1', role: 'analyst'
            });
            const save = Project.prototype.save;
            t.mock.method(Project.prototype, 'save', async function (...args) {
                await mutate(author._id);
                return save.apply(this, args);
            });

            const created = await call('post', '/api/projects', tokenFor(author)).send({ title: `Projeto ${slug}` });

            assert.equal(created.status, 201);
            const entry = await AuditLog.findOne({ entityId: created.body._id }).lean();
            assert.deepEqual(entry.actor, { name: 'Autora Original', username: slug });
            assert.equal(String(entry.user), String(author._id));
        });
    }

    test('a ordenação por usuário segue o autor registrado', async () => {
        const base = { action: 'UPDATE', entity: 'Project', entityId: admin.user._id, user: admin.user._id };
        await AuditLog.create([
            { ...base, actor: { name: 'Zeca', username: 'zeca' } },
            { ...base, actor: { name: 'Bia', username: 'bia' } }
        ]);

        const names = (await listAudit('?sortBy=user&order=asc')).map((entry) => entry.actor.name);
        assert.deepEqual(names, ['Bia', 'Zeca']);
    });

    test('registro antigo não ganha autor inventado nem expõe a senha SMTP', async () => {
        await AuditLog.collection.insertOne({
            action: 'UPDATE', entity: 'SystemConfig', entityId: admin.user._id, user: new mongoose.Types.ObjectId(),
            details: { old: { host: 'a.invalid', pass: 'segredo-sintetico' }, new: { host: 'b.invalid', pass: 'segredo-sintetico' } },
            createdAt: new Date()
        });

        const [entry] = await listAudit();

        assert.equal(entry.actor, undefined);
        assert.equal(entry.user, null);
        assert.deepEqual(entry.details, { old: { host: 'a.invalid' }, new: { host: 'b.invalid' } });
    });

    test('falha ao gravar o registro não desfaz a mudança e deixa o que reconciliar no log', async (t) => {
        t.mock.method(AuditLog.prototype, 'save', async () => { throw new Error('disco cheio'); });
        const error = t.mock.method(logger, 'error', () => {});

        const response = await call('post', '/api/projects', analyst.token).send({ title: 'Sem registro' });

        assert.equal(response.status, 201);
        assert.equal(error.mock.callCount(), 1);
        const [, fields] = error.mock.calls[0].arguments;
        assert.deepEqual(
            [fields.action, fields.entity, fields.targetId],
            ['CREATE', 'Project', response.body._id]
        );
        assert.equal(JSON.stringify(fields).includes(String(analyst.user._id)), false);
    });
});
